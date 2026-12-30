// Electron main process: window, menus, local store and the IPC bridge to
// the SSH engine. The UI never touches Node or the network directly.
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const os = require('os');
const { app, BrowserWindow, ipcMain, dialog, safeStorage, shell, Menu, nativeTheme, session, webContents, powerMonitor, Tray, nativeImage, Notification } = require('electron');
const QRCode = require('qrcode');
const { Store } = require('./store');
const { AppLock } = require('./lock');
const { SshManager } = require('./ssh');
const { PhoneAgent } = require('./agent');
const { findVagrantMachines } = require('./vagrant');
const { readDefaultSshConfig } = require('./sshconfig');

const DOCS_URL = 'https://ramiatoui.com/hostdeck/docs/';
const REPO_URL = 'https://github.com/ramiatoui/hostdeck';
const ROOT = path.join(__dirname, '..', '..');

let win = null;
let store = null;
let ssh = null;
let appLock = null;
let agent = null;
let tray = null;
let quitting = false;
let trayHintShown = false;
const startHidden = process.argv.includes('--hidden')
  || (process.platform === 'darwin' && app.getLoginItemSettings().wasOpenedAtLogin);
const pendingPrompts = new Map();

if (!app.requestSingleInstanceLock()) {
  app.quit();
}

async function cipher() {
  const available = await safeStorage.isAsyncEncryptionAvailable();
  return {
    available: () => available,
    backend: () => (process.platform === 'linux' ? safeStorage.getSelectedStorageBackend() : 'os'),
    encrypt: async (text) => (await safeStorage.encryptStringAsync(text)).toString('base64'),
    decrypt: async (b64) => (await safeStorage.decryptStringAsync(Buffer.from(b64, 'base64'))).result,
  };
}

function send(channel, payload) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
}

/** Ask the user something in the UI. Resolves null if the window goes away. */
// ---- built-in browser ------------------------------------------------------
// Each server gets its own browser session (cookies, cache) whose traffic is
// sent through that server's SSH connection via a local SOCKS5 proxy.
const BROWSE_PREFIX = 'persist:hostdeck-browse-';
const browseSessions = new Map(); // partition -> serverId
const certAllow = new Map(); // serverId -> Set(host) allowed despite certificate errors

function serverIdForContents(contents) {
  for (const [partition, id] of browseSessions) {
    if (session.fromPartition(partition) === contents.session) return id;
  }
  return null;
}

async function openBrowserSession(serverId) {
  if (!store.getServer(serverId)) throw new Error('Server not found');
  const port = await ssh.startProxy(serverId);
  const partition = BROWSE_PREFIX + serverId;
  const ses = session.fromPartition(partition);
  if (!browseSessions.has(partition)) {
    browseSessions.set(partition, serverId);
    // Web pages get no camera, location, notifications and the like.
    ses.setPermissionRequestHandler((_wc, permission, callback) => callback(['clipboard-sanitized-write', 'fullscreen'].includes(permission)));
    ses.setPermissionCheckHandler((_wc, permission) => ['clipboard-sanitized-write', 'fullscreen'].includes(permission));
    ses.on('will-download', (_e, item) => {
      item.once('done', (_ev, state) => send('browser:download', { serverId, state, file: item.getSavePath(), name: item.getFilename() }));
    });
  }
  // <-loopback> stops Chromium from skipping the proxy for localhost, so
  // localhost means the server.
  await ses.setProxy({ proxyRules: `socks5://127.0.0.1:${port}`, proxyBypassRules: '<-loopback>' });
  await ses.closeAllConnections();
  return { partition };
}

async function clearBrowserData(serverId) {
  const ses = session.fromPartition(BROWSE_PREFIX + serverId);
  await ses.clearStorageData();
  await ses.clearCache();
  await ses.clearAuthCache();
  certAllow.delete(serverId);
}

function prompt(kind, payload) {
  return new Promise((resolve) => {
    if (!win || win.isDestroyed()) return resolve(null);
    const id = crypto.randomUUID();
    pendingPrompts.set(id, resolve);
    if (win.isMinimized()) win.restore();
    win.focus();
    send('prompt', { id, kind, payload });
  });
}

function resolveAllPrompts() {
  for (const resolve of pendingPrompts.values()) resolve(null);
  pendingPrompts.clear();
}

/** Register an IPC handler that returns {ok, value} or {ok:false, error}. */
// While the app is locked, only these requests are answered.
const ALLOWED_WHILE_LOCKED = new Set(['app:info', 'lock:status', 'lock:unlock', 'lock:reset', 'lock:now']);

function handle(channel, fn) {
  ipcMain.handle(channel, async (_event, ...args) => {
    if (appLock && appLock.locked && !ALLOWED_WHILE_LOCKED.has(channel)) {
      return { ok: false, error: { message: 'Hostdeck is locked.', code: 'LOCKED' } };
    }
    try {
      return { ok: true, value: await fn(...args) };
    } catch (err) {
      return { ok: false, error: { message: err.message || String(err), code: err.code || null } };
    }
  });
}

// ---- zoom ------------------------------------------------------------------
// Ctrl/Cmd with = or +, - and 0 (main row or numpad) zoom whatever has focus:
// the app itself, or the web page in the Browser tab.
const ZOOM_STEPS = [0.5, 0.67, 0.75, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3];

function nextZoom(current, dir) {
  if (dir === 0) return 1;
  if (dir > 0) return ZOOM_STEPS.find((z) => z > current + 0.001) || ZOOM_STEPS[ZOOM_STEPS.length - 1];
  return [...ZOOM_STEPS].reverse().find((z) => z < current - 0.001) || ZOOM_STEPS[0];
}

function zoomKey(input) {
  const mod = process.platform === 'darwin' ? input.meta : input.control;
  if (!mod || input.alt) return null;
  const { key, code } = input;
  if (key === '=' || key === '+' || code === 'Equal' || code === 'NumpadAdd') return 1;
  if (key === '-' || key === '_' || code === 'Minus' || code === 'NumpadSubtract') return -1;
  if (!input.shift && (key === '0' || code === 'Digit0' || code === 'Numpad0')) return 0;
  return null;
}

function applyZoom(contents, dir) {
  const isPage = contents.getType() === 'webview';
  const next = nextZoom(contents.getZoomFactor(), dir);
  contents.setZoomFactor(next);
  if (!isPage) store.updateSettings({ uiZoom: next });
  send('zoom', { target: isPage ? 'page' : 'app', percent: Math.round(next * 100) });
}

function zoomFocused(dir) {
  const focused = webContents.getFocusedWebContents();
  const target = focused && (focused === (win && win.webContents) || focused.getType() === 'webview') ? focused : win && win.webContents;
  if (target) applyZoom(target, dir);
}

// ---- app lock --------------------------------------------------------------

function pick(obj, keys) {
  return Object.fromEntries(keys.map((k) => [k, obj[k]]));
}

function lockNow() {
  if (appLock && !appLock.locked && appLock.lock()) send('lock', { locked: true });
}

function lockFromShortcut() {
  if (appLock && appLock.enabled) lockNow();
  else send('menu', 'lock-setup');
}

function startAutoLock() {
  // Idle time is system-wide, so typing in a web page or terminal counts too.
  setInterval(() => {
    const minutes = Number(store.getSettings().autoLockMinutes) || 0;
    if (appLock.enabled && !appLock.locked && minutes > 0 && powerMonitor.getSystemIdleTime() >= minutes * 60) lockNow();
  }, 10000);
  for (const ev of ['lock-screen', 'suspend']) {
    powerMonitor.on(ev, () => { if (store.getSettings().lockOnSleep) lockNow(); });
  }
}

function createWindow() {
  const settings = store.getSettings();
  nativeTheme.themeSource = settings.theme || 'system';
  win = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 900,
    minHeight: 560,
    title: 'Hostdeck',
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#121822' : '#f3f5f8',
    icon: path.join(ROOT, 'build', 'icon.png'),
    show: false,
    webPreferences: {
      preload: path.join(ROOT, 'src', 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
      webviewTag: true, // the Browser tab; locked down in will-attach-webview
    },
  });
  win.once('ready-to-show', () => {
    if (!(startHidden && keepRunningInBackground() && !win.hiddenStartUsed)) win.show();
    win.hiddenStartUsed = true;
  });
  win.webContents.on('did-finish-load', () => {
    const z = Number(store.getSettings().uiZoom) || 1;
    if (z !== 1) win.webContents.setZoomFactor(z);
  });
  win.webContents.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown') return;
    const dir = zoomKey(input);
    if (dir === null) return;
    event.preventDefault();
    applyZoom(win.webContents, dir);
  });
  // The UI blocks unload while a file has unsaved edits; ask instead of
  // silently refusing to close.
  win.webContents.on('will-prevent-unload', (event) => {
    const choice = dialog.showMessageBoxSync(win, {
      type: 'warning',
      buttons: ['Discard changes', 'Keep editing'],
      defaultId: 1,
      cancelId: 1,
      message: 'You have unsaved changes',
      detail: 'A file you are editing has changes that were not saved to the server.',
    });
    if (choice === 0) event.preventDefault();
  });
  win.loadFile(path.join(ROOT, 'src', 'renderer', 'index.html'));
  win.on('close', (event) => {
    // With phone access on, closing the window keeps Hostdeck running in the
    // tray so the phone can still reach this computer.
    if (quitting || !keepRunningInBackground()) return;
    event.preventDefault();
    win.hide();
    if (!trayHintShown && Notification.isSupported()) {
      trayHintShown = true;
      new Notification({ title: 'Hostdeck is still running', body: 'Your phone can keep using this computer. Quit from the Hostdeck icon in the tray.' }).show();
    }
  });
  win.on('closed', () => {
    resolveAllPrompts();
    win = null;
  });
}

// ---- phone access: approvals, tray, open at login --------------------------

function showWindow() {
  if (!win) createWindow();
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

function keepRunningInBackground() {
  return Boolean(agent && agent.cfg.enabled && store.getSettings().keepInTray !== false);
}

async function approve(kind, info) {
  showWindow();
  let user = '';
  try { user = os.userInfo().username; } catch (_) { /* ignore */ }
  const opts = kind === 'pair'
    ? {
      type: 'question',
      buttons: ['Allow', "Don't allow"],
      defaultId: 1,
      cancelId: 1,
      message: `Allow “${info.name}” to use this computer?`,
      detail: `It will be able to run commands, open a terminal and read and change your files as ${user || 'you'}, from anywhere it can reach this computer. Only allow a phone you just paired yourself.\n\nFrom: ${info.address}\nPhone key: ${info.fingerprint}`,
    }
    : {
      type: 'question',
      buttons: ['Copy servers', "Don't allow"],
      defaultId: 1,
      cancelId: 1,
      message: `Copy your ${info.count} server${info.count === 1 ? '' : 's'} to “${info.name}”?`,
      detail: 'This includes saved passwords, private keys and passphrases, so the phone can connect on its own. They travel over the encrypted, paired connection and are kept in the phone’s secure storage.',
    };
  const { response } = await dialog.showMessageBox(win, opts);
  return response === 0;
}

function trayIcon() {
  const img = nativeImage.createFromPath(path.join(ROOT, 'build', 'icon.png'));
  return img.isEmpty() ? img : img.resize({ width: process.platform === 'darwin' ? 18 : 22, height: process.platform === 'darwin' ? 18 : 22 });
}

function updateTray() {
  const want = Boolean(agent && agent.cfg.enabled);
  if (!want) {
    if (tray) tray.destroy();
    tray = null;
    return;
  }
  if (!tray) {
    tray = new Tray(trayIcon());
    tray.setToolTip('Hostdeck');
    tray.on('click', () => showWindow());
  }
  const st = agent.status();
  const online = st.devices.filter((d) => d.online).map((d) => d.name);
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: 'Open Hostdeck', click: () => showWindow() },
    { type: 'separator' },
    { label: online.length ? `Connected: ${online.join(', ')}` : 'Phone access is on', enabled: false },
    { label: 'Turn off phone access', click: () => agent.update({ enabled: false }).catch(() => null) },
    { type: 'separator' },
    { label: 'Quit Hostdeck', click: () => { quitting = true; app.quit(); } },
  ]));
}

function linuxAutostartFile() {
  return path.join(app.getPath('home'), '.config', 'autostart', 'hostdeck.desktop');
}

function openAtLogin() {
  if (process.platform === 'linux') return fs.existsSync(linuxAutostartFile());
  return app.getLoginItemSettings().openAtLogin;
}

function setOpenAtLogin(on) {
  if (process.platform === 'linux') {
    const file = linuxAutostartFile();
    if (!on) {
      try { fs.unlinkSync(file); } catch (_) { /* already off */ }
      return;
    }
    const exe = process.env.APPIMAGE || process.execPath;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, [
      '[Desktop Entry]',
      'Type=Application',
      'Name=Hostdeck',
      `Exec="${exe}" --hidden`,
      'Icon=hostdeck',
      'X-GNOME-Autostart-enabled=true',
      'Comment=Keeps phone access to this computer available',
      '',
    ].join('\n'));
    return;
  }
  app.setLoginItemSettings({ openAtLogin: Boolean(on), args: ['--hidden'] });
}

function buildMenu() {
  const isMac = process.platform === 'darwin';
  const template = [
    ...(isMac ? [{ role: 'appMenu' }] : []),
    {
      label: 'File',
      submenu: [
        { label: 'Add server', accelerator: 'CmdOrCtrl+N', click: () => send('menu', 'add-server') },
        { label: 'Import from SSH config', click: () => send('menu', 'import-ssh-config') },
        { label: 'Import Vagrant machines', click: () => send('menu', 'import-vagrant') },
        { type: 'separator' },
        { label: 'Settings', accelerator: 'CmdOrCtrl+,', click: () => send('menu', 'settings') },
        { label: 'Lock Hostdeck', accelerator: 'CmdOrCtrl+Shift+L', click: () => lockFromShortcut() },
        { type: 'separator' },
        isMac ? { role: 'close' } : { role: 'quit' },
      ],
    },
    { role: 'editMenu' },
    {
      label: 'View',
      submenu: [
        // Keys are handled in before-input-event so they also work while a
        // web page in the Browser tab has focus; the menu only shows them.
        { label: 'Actual size', accelerator: 'CmdOrCtrl+0', registerAccelerator: false, click: () => zoomFocused(0) },
        { label: 'Zoom in', accelerator: 'CmdOrCtrl+=', registerAccelerator: false, click: () => zoomFocused(1) },
        { label: 'Zoom out', accelerator: 'CmdOrCtrl+-', registerAccelerator: false, click: () => zoomFocused(-1) },
        { type: 'separator' },
        { role: 'togglefullscreen' },
        { role: 'toggleDevTools' },
      ],
    },
    { role: 'windowMenu' },
    {
      role: 'help',
      submenu: [
        { label: 'Documentation', click: () => shell.openExternal(DOCS_URL) },
        { label: 'Source code', click: () => shell.openExternal(REPO_URL) },
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

function registerIpc() {
  ipcMain.handle('prompt:answer', (_e, id, answer) => {
    const resolve = pendingPrompts.get(id);
    if (resolve) {
      pendingPrompts.delete(id);
      resolve(answer);
    }
  });

  // App
  handle('app:info', () => ({
    version: app.getVersion(),
    platform: process.platform,
    security: store.securityInfo(),
  }));
  handle('app:openExternal', (url) => {
    if (!/^https:\/\//.test(url)) throw new Error('Only https links can be opened');
    return shell.openExternal(url);
  });
  handle('app:showDataFolder', () => shell.showItemInFolder(store.file));
  handle('app:fullscreen', () => { if (win) win.setFullScreen(!win.isFullScreen()); });

  // Servers
  handle('servers:list', () => store.listServers());
  handle('servers:save', async (input) => {
    const before = input.id ? store.getServer(input.id) : null;
    const saved = await store.upsertServer(input);
    // Changing how we reach the server makes the open connection stale.
    const keys = ['host', 'port', 'username', 'auth', 'keyPath', 'jumpId', 'legacyAlgorithms', 'agentForward'];
    const secretsChanged = ['password', 'keyText', 'passphrase'].some((k) => input[k] !== undefined);
    if (before && ssh.isConnected(saved.id) && (secretsChanged || keys.some((k) => before[k] !== saved[k]))) {
      ssh.disconnect(saved.id);
    }
    return saved;
  });
  handle('servers:delete', async (id) => {
    await clearBrowserData(id);
    ssh.disconnect(id);
    store.deleteServer(id);
  });
  handle('servers:duplicate', (id) => store.duplicateServer(id));
  handle('sshconfig:read', () => readDefaultSshConfig());
  handle('vagrant:find', () => findVagrantMachines());
  handle('sshconfig:import', async (hosts) => {
    const created = {};
    for (const h of hosts) {
      const s = await store.upsertServer({
        name: h.name || h.alias,
        group: h.group || '',
        host: h.host,
        port: h.port,
        username: h.username,
        auth: h.keyPath ? 'key' : 'agent',
        keyPath: h.keyPath,
      });
      created[h.alias] = s.id;
    }
    // Link ProxyJump aliases to the servers just created (or existing ones by name).
    const all = store.listServers();
    for (const h of hosts) {
      if (!h.proxyJump) continue;
      const first = h.proxyJump.split(',')[0].trim();
      const jumpId = created[first] || (all.find((s) => s.name === first) || {}).id;
      if (jumpId && jumpId !== created[h.alias]) {
        const s = store.getServer(created[h.alias]);
        await store.upsertServer({ ...s, jumpId });
      }
    }
    return Object.keys(created).length;
  });

  // Known hosts, history, snippets, settings
  handle('hosts:list', () => store.listKnownHosts());
  handle('hosts:forget', (key) => {
    const i = key.lastIndexOf(':');
    store.forgetHost(key.slice(0, i), key.slice(i + 1));
  });
  handle('history:get', (serverId) => store.getHistory(serverId));
  handle('history:clear', (serverId) => store.clearHistory(serverId));
  handle('snippets:list', () => store.listSnippets());
  handle('snippets:save', (s) => store.upsertSnippet(s));
  handle('snippets:delete', (id) => store.deleteSnippet(id));
  handle('settings:get', () => store.getSettings());
  handle('settings:update', (patch) => {
    const next = store.updateSettings(patch);
    if (patch.theme) nativeTheme.themeSource = patch.theme;
    return next;
  });

  // Export / import (servers and snippets, never secrets)
  handle('data:export', async () => {
    const res = await dialog.showSaveDialog(win, {
      title: 'Export servers',
      defaultPath: 'hostdeck-servers.json',
      filters: [{ name: 'JSON', extensions: ['json'] }],
    });
    if (res.canceled || !res.filePath) return null;
    fs.writeFileSync(res.filePath, JSON.stringify(store.exportData(), null, 2));
    return res.filePath;
  });
  handle('data:import', async () => {
    const res = await dialog.showOpenDialog(win, {
      title: 'Import servers',
      filters: [{ name: 'JSON', extensions: ['json'] }],
      properties: ['openFile'],
    });
    if (res.canceled || !res.filePaths[0]) return null;
    return store.importData(JSON.parse(fs.readFileSync(res.filePaths[0], 'utf8')));
  });

  // Dialogs
  handle('dialog:pickKey', async () => {
    const res = await dialog.showOpenDialog(win, {
      title: 'Choose a private key',
      defaultPath: path.join(app.getPath('home'), '.ssh'),
      properties: ['openFile', 'showHiddenFiles'],
    });
    return res.canceled ? null : res.filePaths[0];
  });
  handle('dialog:pickUploads', async (kind) => {
    const res = await dialog.showOpenDialog(win, {
      title: kind === 'folder' ? 'Upload folders' : 'Upload files',
      properties: [kind === 'folder' ? 'openDirectory' : 'openFile', 'multiSelections', 'showHiddenFiles'],
    });
    return res.canceled ? [] : res.filePaths;
  });

  // SSH
  handle('ssh:connect', (serverId) => ssh.connect(serverId));
  handle('ssh:disconnect', (serverId) => ssh.disconnect(serverId));
  handle('ssh:connected', () => ssh.connectedIds());
  handle('ssh:health', (serverId) => ssh.health(serverId));
  handle('exec:run', (serverId, command, opts) => ssh.exec(serverId, command, opts));
  handle('exec:cancel', (runId) => ssh.cancelExec(runId));
  handle('shell:open', (serverId, size) => ssh.openShell(serverId, size));
  handle('docker:list', (serverId) => ssh.docker(serverId));
  handle('docker:action', (serverId, action, container) => ssh.dockerAction(serverId, action, container));
  handle('docker:logs', (serverId, container, opts) => ssh.dockerLogs(serverId, container, opts));
  handle('docker:follow', (serverId, container, opts, runId) => ssh.dockerFollow(serverId, container, opts, runId));
  handle('docker:clearLogs', (serverId, container) => ssh.dockerClearLogs(serverId, container));
  handle('docker:update', (serverId, container, runId) => ssh.dockerUpdate(serverId, container, runId));
  handle('shell:resize', (shellId, cols, rows) => ssh.resizeShell(shellId, cols, rows));
  handle('shell:close', (shellId) => ssh.closeShell(shellId));
  ipcMain.on('shell:write', (_e, shellId, data) => { if (!appLock.locked) ssh.writeShell(shellId, data); });

  // App lock
  handle('lock:status', () => ({ ...appLock.status(), ...pick(store.getSettings(), ['autoLockMinutes', 'lockOnSleep']) }));
  handle('lock:unlock', (pin) => {
    const res = appLock.unlock(pin);
    if (res.ok) send('lock', { locked: false });
    return res;
  });
  handle('lock:now', () => { lockNow(); return appLock.status(); });
  handle('lock:set', (pin, current) => { appLock.setPin(pin, current); return appLock.status(); });
  handle('lock:disable', (current) => { appLock.disable(current); return appLock.status(); });
  handle('lock:reset', async () => {
    ssh.disconnectAll();
    for (const s of store.listServers()) await clearBrowserData(s.id);
    appLock.reset();
    agent.forgetDevices();
    send('lock', { locked: false });
    return appLock.status();
  });

  // Phone access
  const agentStatus = () => ({ ...agent.status(), keepInTray: store.getSettings().keepInTray !== false, openAtLogin: openAtLogin() });
  handle('agent:status', () => agentStatus());
  handle('agent:update', async (patch = {}) => {
    if (patch.keepInTray !== undefined) store.updateSettings({ keepInTray: Boolean(patch.keepInTray) });
    if (patch.openAtLogin !== undefined) setOpenAtLogin(Boolean(patch.openAtLogin));
    const agentPatch = pick(patch, ['enabled', 'lan', 'port', 'windowsShell']);
    if (Object.keys(agentPatch).length) await agent.update(agentPatch);
    updateTray();
    return agentStatus();
  });
  handle('agent:relay', async (serverId) => { await agent.setRelay(serverId || null); return agentStatus(); });
  handle('agent:pair', async () => {
    const res = await agent.startPairing();
    const svg = await QRCode.toString(res.link, { type: 'svg', margin: 1, errorCorrectionLevel: 'M' });
    return { link: res.link, expiresAt: res.expiresAt, svg, fingerprint: res.payload.k, addresses: res.payload.a, port: res.payload.p };
  });
  handle('agent:cancelPair', () => { agent.cancelPairing(); return agentStatus(); });
  handle('agent:remove', async (id) => { await agent.removeDevice(id); return agentStatus(); });
  handle('agent:fingerprint', () => agent.hostKeyFingerprint());

  // Saved logins for the Browser tab
  handle('logins:list', (serverId, origin) => store.listLogins(serverId, origin));
  handle('logins:all', () => store.allLogins());
  handle('logins:password', (serverId, origin, id) => store.getLoginPassword(serverId, origin, id));
  handle('logins:check', async (serverId, origin, username, password) => ({
    saved: await store.hasLogin(serverId, origin, username, password),
    exists: store.listLogins(serverId, origin).some((l) => l.username === String(username || '')),
    never: store.isNeverSave(serverId, origin),
    canStore: store.securityInfo().encrypted,
  }));
  handle('logins:save', (serverId, origin, username, password) => store.saveLogin(serverId, origin, username, password));
  handle('logins:delete', (serverId, origin, id) => store.deleteLogin(serverId, origin, id));
  handle('logins:never', (serverId, origin) => store.neverSaveFor(serverId, origin));

  // Browser
  handle('browser:open', (serverId) => openBrowserSession(serverId));
  handle('browser:ports', (serverId) => ssh.listeningPorts(serverId));
  handle('browser:allowCert', (serverId, host) => {
    if (!certAllow.has(serverId)) certAllow.set(serverId, new Set());
    certAllow.get(serverId).add(host);
  });
  handle('browser:clearData', (serverId) => clearBrowserData(serverId));

  // SFTP
  handle('sftp:home', (serverId) => ssh.home(serverId));
  handle('sftp:list', (serverId, dir) => ssh.list(serverId, dir));
  handle('sftp:find', (serverId, dir, query) => ssh.findFiles(serverId, dir, query));
  handle('sftp:read', (serverId, p) => ssh.readFile(serverId, p));
  handle('sftp:write', (serverId, p, content, opts) => ssh.writeFile(serverId, p, content, opts));
  handle('sftp:mkdir', (serverId, p) => ssh.mkdir(serverId, p));
  handle('sftp:rename', (serverId, a, b) => ssh.rename(serverId, a, b));
  handle('sftp:chmod', (serverId, p, mode) => ssh.chmod(serverId, p, mode));
  handle('sftp:remove', (serverId, p) => ssh.remove(serverId, p));
  handle('sftp:upload', (serverId, localPaths, remoteDir, transferId) => ssh.upload(serverId, localPaths, remoteDir, { transferId }));
  handle('sftp:download', async (serverId, remotePath, isDir, transferId) => {
    const name = path.posix.basename(remotePath);
    let target;
    if (isDir) {
      const res = await dialog.showOpenDialog(win, { title: 'Download folder to…', properties: ['openDirectory', 'createDirectory'] });
      if (res.canceled || !res.filePaths[0]) return null;
      target = path.join(res.filePaths[0], name);
    } else {
      const res = await dialog.showSaveDialog(win, { title: 'Save file', defaultPath: path.join(app.getPath('downloads'), name) });
      if (res.canceled || !res.filePath) return null;
      target = res.filePath;
    }
    await ssh.download(serverId, remotePath, target, { transferId });
    return target;
  });
  handle('sftp:reveal', (localPath) => shell.showItemInFolder(localPath));

  for (const ev of ['status', 'exec:data', 'exec:exit', 'shell:data', 'shell:exit', 'transfer', 'tunnel:error']) {
    ssh.on(ev, (payload) => send(ev, payload));
  }
}

app.on('web-contents-created', (_e, contents) => {
  if (contents.getType() === 'webview') {
    // Pages in the Browser tab: links that open a new window load in place.
    contents.setWindowOpenHandler(({ url }) => {
      if (/^https?:\/\//i.test(url)) contents.loadURL(url);
      return { action: 'deny' };
    });
    // Pages swallow key presses, so pass the app's shortcuts back to the UI.
    contents.on('before-input-event', (event, input) => {
      if (input.type !== 'keyDown') return;
      const zoomDir = zoomKey(input);
      if (zoomDir !== null) {
        event.preventDefault();
        applyZoom(contents, zoomDir);
        return;
      }
      const mod = process.platform === 'darwin' ? input.meta : input.control;
      const key = input.key.toLowerCase();
      let action = null;
      if (mod && !input.shift && key === 'l') action = 'address';
      else if ((mod && !input.shift && key === 'r') || input.key === 'F5') action = 'reload';
      else if (input.alt && input.key === 'ArrowLeft') action = 'back';
      else if (input.alt && input.key === 'ArrowRight') action = 'forward';
      else if (mod && !input.shift && ['1', '2', '3', '4', '5'].includes(input.key)) action = `tab${input.key}`;
      else if (mod && input.shift && key === 'f') action = 'focus';
      else if (mod && input.shift && key === 'l') {
        event.preventDefault();
        lockFromShortcut();
        return;
      }
      else if (input.key === 'F11' && process.platform !== 'darwin') {
        event.preventDefault();
        if (win) win.setFullScreen(!win.isFullScreen());
        return;
      }
      if (!action) return;
      const serverId = serverIdForContents(contents);
      if (!serverId) return;
      event.preventDefault();
      send('browser:key', { serverId, action });
    });
    return;
  }
  contents.setWindowOpenHandler(({ url }) => {
    if (/^https:\/\//.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  contents.on('will-navigate', (event) => event.preventDefault());
  // Only allow browser views that use a server's tunnelled session, with no
  // Node access or preload scripts.
  contents.on('will-attach-webview', (event, webPreferences, params) => {
    if (!String(params.partition || '').startsWith(BROWSE_PREFIX) || !browseSessions.has(params.partition)
      || (params.src && !/^(https?:|about:blank)/i.test(params.src))) {
      event.preventDefault();
      return;
    }
    // Only our own small preload (sign-in capture and fill), never one from the page.
    webPreferences.preload = path.join(ROOT, 'src', 'webview-preload.js');
    webPreferences.nodeIntegration = false;
    webPreferences.nodeIntegrationInSubFrames = false;
    webPreferences.contextIsolation = true;
    webPreferences.sandbox = true;
    webPreferences.webviewTag = false;
  });
});

// Internal tools often use self-signed certificates. Ask once per host.
app.on('certificate-error', (event, contents, url, error, _cert, callback) => {
  const serverId = contents.getType() === 'webview' ? serverIdForContents(contents) : null;
  if (!serverId) return callback(false);
  event.preventDefault();
  let host = '';
  try { host = new URL(url).host; } catch (_) { /* ignore */ }
  const allowed = certAllow.has(serverId) && certAllow.get(serverId).has(host);
  if (!allowed) send('browser:cert', { serverId, url, host, error });
  callback(allowed);
});

// HTTP basic/digest sign-in pages (for example a panel behind nginx auth).
app.on('login', (event, contents, details, authInfo, callback) => {
  const serverId = contents && contents.getType() === 'webview' ? serverIdForContents(contents) : null;
  if (!serverId || authInfo.isProxy) return;
  event.preventDefault();
  const server = store.getServer(serverId);
  prompt('http-login', {
    server: { name: server.name, host: server.host, port: server.port, username: server.username },
    site: authInfo.host + (authInfo.port && ![80, 443].includes(authInfo.port) ? `:${authInfo.port}` : ''),
    realm: authInfo.realm || '',
  }).then((answer) => {
    if (answer && typeof answer.username === 'string') callback(answer.username, answer.password || '');
    else callback();
  });
});

app.on('second-instance', () => {
  // Opening Hostdeck again while it runs in the tray shows the window.
  if (app.isReady() && store) showWindow();
});

app.whenReady().then(async () => {
  store = new Store({ dir: app.getPath('userData'), cipher: await cipher() });
  ssh = new SshManager({ store, prompt });
  appLock = new AppLock(store);
  startAutoLock();
  agent = new PhoneAgent({ store, ssh, approve, isLocked: () => appLock.locked, appVersion: app.getVersion() });
  agent.on('status', () => { send('agent:status', null); updateTray(); });
  agent.on('device', (e) => {
    send('agent:device', e);
    if (e.event === 'connected' && (!win || !win.isVisible()) && Notification.isSupported()) {
      new Notification({ title: `${e.name} connected`, body: 'Your phone is using this computer through Hostdeck.' }).show();
    }
  });
  registerIpc();
  buildMenu();
  createWindow();
  agent.start().then(() => updateTray()).catch((err) => console.error('Phone access failed to start:', err.message));
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('before-quit', () => {
  quitting = true;
  if (agent) agent.stop().catch(() => null);
  if (ssh) ssh.disconnectAll();
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin' && !keepRunningInBackground()) app.quit();
});
