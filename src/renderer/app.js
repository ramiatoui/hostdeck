// Hostdeck UI. Plain DOM, no framework: the state is small and local.
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { createEditor } from './editor.js';

const bridge = window.hostdeck;
const api = {
  ...bridge,
  async call(channel, ...args) {
    const res = await bridge.invoke(channel, ...args);
    if (res && res.ok === false) {
      const err = new Error(res.error.message);
      err.code = res.error.code;
      throw err;
    }
    return res ? res.value : undefined;
  },
};
const isMac = api.platform === 'darwin';
const MOD = isMac ? '⌘' : 'Ctrl';
const MAX_RUN_OUTPUT = 2 * 1024 * 1024;
const MAX_RUNS = 30;
const COLORS = ['', '#f2b950', '#6fcf97', '#8fb4ff', '#e3a8f0', '#ef6a6a', '#5ad1d1'];
const RISKY = /(\brm\s+-[a-z]*r[a-z]*f?\s+\/(\s|$|\*))|\bmkfs\b|\bdd\s+.*of=\/dev\/|\b(shutdown|reboot|poweroff|halt)\b|:\(\)\s*\{|>\s*\/dev\/sd[a-z]/i;

const state = {
  servers: [],
  status: {}, // serverId -> { state, message }
  selected: null,
  query: '',
  snippets: [],
  settings: {},
  info: null,
  views: {}, // serverId -> per-server UI state
};
const runsById = new Map();
// Output streamed for something other than a Run result (followed logs,
// image updates), by run id.
const streamsById = new Map();
const transfers = new Map();

// ---------------------------------------------------------------------------
// tiny helpers

function h(tag, attrs, ...children) {
  const el = tag === 'svg' ? document.createElementNS('http://www.w3.org/2000/svg', 'svg') : document.createElement(tag);
  if (attrs) {
    for (const [k, v] of Object.entries(attrs)) {
      if (v === null || v === undefined || v === false) continue;
      if (k === 'class') el.setAttribute('class', v);
      else if (k === 'html') el.innerHTML = v;
      else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2).toLowerCase(), v);
      else if (k === 'style' && typeof v === 'object') Object.assign(el.style, v);
      else if (k in el && typeof v !== 'string') el[k] = v;
      else el.setAttribute(k, v === true ? '' : v);
    }
  }
  for (const c of children.flat()) {
    if (c === null || c === undefined || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return el;
}

const icon = (paths, cls = '') => h('svg', { class: cls, viewBox: '0 0 24 24', 'aria-hidden': 'true', html: paths });
const ICONS = {
  play: '<path d="M7 5v14l11-7z" fill="currentColor" stroke="none"/>',
  stop: '<rect x="6" y="6" width="12" height="12" rx="1.5" fill="currentColor" stroke="none"/>',
  dir: '<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>',
  file: '<path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5"/>',
  link: '<path d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1"/><path d="M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1"/>',
  up: '<path d="M12 19V5M5 12l7-7 7 7"/>',
  refresh: '<path d="M20 11a8 8 0 1 0-2.3 5.7"/><path d="M20 4v7h-7"/>',
  back: '<path d="M19 12H5M11 6l-6 6 6 6"/>',
  expand: '<path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5"/>',
  collapse: '<path d="M9 4v5H4M15 4v5h5M9 20v-5H4M15 20v-5h5"/>',
  forward: '<path d="M5 12h14M13 6l6 6-6 6"/>',
  close: '<path d="M6 6l12 12M18 6 6 18"/>',
  more: '<circle cx="5" cy="12" r="1.3" fill="currentColor"/><circle cx="12" cy="12" r="1.3" fill="currentColor"/><circle cx="19" cy="12" r="1.3" fill="currentColor"/>',
  upload: '<path d="M12 16V4M6 10l6-6 6 6"/><path d="M4 20h16"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  copy: '<rect x="8" y="8" width="12" height="12" rx="2"/><path d="M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2"/>',
};

function fmtBytes(n) {
  if (n === undefined || n === null) return '';
  if (n < 1024) return `${n} B`;
  const u = ['KB', 'MB', 'GB', 'TB'];
  let i = -1;
  do { n /= 1024; i += 1; } while (n >= 1024 && i < u.length - 1);
  return `${n.toFixed(n < 10 ? 1 : 0)} ${u[i]}`;
}
function fmtDate(sec) {
  if (!sec) return '';
  const d = new Date(sec * 1000);
  const sameYear = d.getFullYear() === new Date().getFullYear();
  return d.toLocaleString(undefined, { month: 'short', day: 'numeric', ...(sameYear ? { hour: '2-digit', minute: '2-digit' } : { year: 'numeric' }) });
}
function fmtMode(mode, type) {
  const c = (bits) => (bits & 4 ? 'r' : '-') + (bits & 2 ? 'w' : '-') + (bits & 1 ? 'x' : '-');
  const t = type === 'dir' ? 'd' : type === 'link' ? 'l' : '-';
  return t + c(mode >> 6) + c(mode >> 3) + c(mode);
}
function fmtDuration(ms) {
  if (ms < 1000) return `${ms} ms`;
  if (ms < 60000) return `${(ms / 1000).toFixed(1)} s`;
  return `${Math.floor(ms / 60000)} min ${Math.round((ms % 60000) / 1000)} s`;
}
const joinPath = (dir, name) => (dir.endsWith('/') ? dir + name : `${dir}/${name}`);
const parentOf = (p) => (p === '/' ? '/' : p.replace(/\/[^/]+\/?$/, '') || '/');
const serverById = (id) => state.servers.find((s) => s.id === id);
const statusOf = (id) => (state.status[id] && state.status[id].state) || 'disconnected';

function view(id) {
  if (!state.views[id]) {
    state.views[id] = {
      tab: 'run',
      runs: [],
      cwd: '',
      keepOpen: Boolean(state.settings.keepOpenByDefault),
      history: [],
      draft: '',
      files: { path: null, entries: [], loading: false, selected: null, filter: '', deep: null, deepLoading: false },
      shell: null, // { shellId, term, fit, el }
      editor: null, // { path, file, instance, dirty }
    };
  }
  return state.views[id];
}

// ---------------------------------------------------------------------------
// toasts, menus, modals

function toast(message, kind = 'info', title = '') {
  const el = h('div', { class: `toast ${kind}` }, title ? h('strong', null, `${title} `) : null, message);
  document.getElementById('toasts').append(el);
  setTimeout(() => el.remove(), kind === 'error' ? 7000 : 3500);
}
function showError(err, title = 'Error') {
  toast(err && err.message ? err.message : String(err), 'error', `${title}.`);
}

let openMenuEl = null;
function closeMenu() {
  if (openMenuEl) openMenuEl.remove();
  openMenuEl = null;
}
function showMenu(anchor, items) {
  closeMenu();
  const menu = h('div', { class: 'menu', role: 'menu' });
  for (const it of items) {
    if (it === '-') { menu.append(h('hr')); continue; }
    menu.append(h('button', { role: 'menuitem', class: it.danger ? 'danger' : '', onclick: () => { closeMenu(); it.run(); } }, it.label));
  }
  document.body.append(menu);
  const r = anchor.getBoundingClientRect();
  const mw = menu.offsetWidth;
  const mh = menu.offsetHeight;
  menu.style.left = `${Math.max(8, Math.min(r.right - mw, window.innerWidth - mw - 8))}px`;
  menu.style.top = `${r.bottom + mh + 8 > window.innerHeight ? r.top - mh - 4 : r.bottom + 4}px`;
  openMenuEl = menu;
  menu.querySelector('button').focus();
}
document.addEventListener('mousedown', (e) => { if (openMenuEl && !openMenuEl.contains(e.target)) closeMenu(); });

const modalStack = [];
function openModal({ title, desc, body, foot, wide, onCancel }) {
  const root = document.getElementById('modal-root');
  const box = h('div', { class: `modal${wide ? ' wide' : ''}`, role: 'dialog', 'aria-modal': 'true', 'aria-label': title },
    h('div', { class: 'modal-head' }, h('h2', null, title), desc ? h('p', null, desc) : null),
    body && (!Array.isArray(body) || body.some(Boolean)) ? h('div', { class: 'modal-body' }, body) : null,
    foot ? h('div', { class: 'modal-foot' }, foot) : null);
  const backdrop = h('div', { class: 'backdrop' }, box);
  const prevFocus = document.activeElement;
  const entry = {
    close() {
      backdrop.remove();
      const i = modalStack.indexOf(entry);
      if (i >= 0) modalStack.splice(i, 1);
      if (prevFocus && prevFocus.focus) prevFocus.focus();
    },
    cancel() {
      entry.close();
      if (onCancel) onCancel();
    },
    el: box,
  };
  backdrop.addEventListener('mousedown', (e) => { if (e.target === backdrop) entry.cancel(); });
  root.append(backdrop);
  modalStack.push(entry);
  const first = box.querySelector('input:not([type=hidden]):not([disabled]), textarea, select, button.primary');
  if (first) setTimeout(() => first.focus(), 0);
  return entry;
}

function confirmDialog({ title, desc, confirm = 'Confirm', danger = false, extra }) {
  return new Promise((resolve) => {
    let m;
    const done = (v) => { m.close(); resolve(v); };
    m = openModal({
      title,
      desc,
      body: extra || null,
      onCancel: () => resolve(false),
      foot: [
        h('button', { class: 'btn', onclick: () => done(false) }, 'Cancel'),
        h('button', { class: `btn ${danger ? 'danger solid' : 'primary'}`, onclick: () => done(true) }, confirm),
      ],
    });
  });
}

function inputDialog({ title, desc, label, value = '', confirm = 'Save', mono = true }) {
  return new Promise((resolve) => {
    const input = h('input', { type: 'text', value, class: mono ? 'mono-input' : '', spellcheck: false });
    let m;
    const submit = () => { m.close(); resolve(input.value); };
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter') submit(); });
    m = openModal({
      title,
      desc,
      body: h('label', { class: 'field' }, h('span', null, label), input),
      onCancel: () => resolve(null),
      foot: [
        h('button', { class: 'btn', onclick: () => { m.close(); resolve(null); } }, 'Cancel'),
        h('button', { class: 'btn primary', onclick: submit }, confirm),
      ],
    });
    setTimeout(() => {
      input.focus();
      const dot = value.lastIndexOf('.');
      input.setSelectionRange(0, dot > 0 && !value.endsWith('/') ? dot : value.length);
    }, 0);
  });
}

document.addEventListener('keydown', (e) => {
  if (state.locked) return;
  if (e.key === 'Escape') {
    if (openMenuEl) return closeMenu();
    const top = modalStack[modalStack.length - 1];
    if (top) { e.preventDefault(); top.cancel(); }
  }
});

// ---------------------------------------------------------------------------
// prompts coming from the SSH engine (host keys, passwords, 2FA)

const promptQueue = [];
let promptOpen = false;
api.on('prompt', (p) => { promptQueue.push(p); nextPrompt(); });

function nextPrompt() {
  if (promptOpen || !promptQueue.length) return;
  promptOpen = true;
  const { id, kind, payload } = promptQueue.shift();
  const answer = (value) => {
    api.answerPrompt(id, value);
    promptOpen = false;
    nextPrompt();
  };
  const who = `${payload.server.username}@${payload.server.host}${payload.server.port !== 22 ? `:${payload.server.port}` : ''}`;
  let m;

  if (kind === 'hostkey') {
    const body = [];
    if (payload.changed) {
      body.push(h('div', { class: 'note warn' },
        h('strong', null, 'The host key has changed. '),
        'This happens after a server is rebuilt or its SSH keys are regenerated, but it can also mean someone is intercepting the connection. Only continue if you know why it changed.'));
      body.push(h('div', { class: 'muted' }, 'Previously trusted'), h('code', { class: 'fingerprint' }, payload.previous));
      body.push(h('div', { class: 'muted' }, `New ${payload.type} key`), h('code', { class: 'fingerprint' }, payload.fingerprint));
    } else {
      body.push(h('p', { class: 'muted', style: { margin: '0 0 6px' } }, `This is the first connection to ${payload.server.host}. Check that the ${payload.type} fingerprint matches the server's before trusting it.`));
      body.push(h('code', { class: 'fingerprint' }, payload.fingerprint));
      body.push(h('p', { class: 'muted', style: { margin: 0, fontSize: '12.5px' } }, 'On the server: ', h('span', { class: 'mono' }, 'ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub')));
    }
    m = openModal({
      title: payload.changed ? `Host key changed for ${payload.server.name}` : `Trust ${payload.server.name}?`,
      body,
      onCancel: () => answer(null),
      foot: payload.changed
        ? [
          h('button', { class: 'btn danger', onclick: () => { m.close(); answer('trust'); } }, 'Trust new key'),
          h('span', { class: 'spacer' }),
          h('button', { class: 'btn primary', onclick: () => { m.close(); answer(null); } }, 'Cancel connection'),
        ]
        : [
          h('button', { class: 'btn', onclick: () => { m.close(); answer(null); } }, 'Cancel'),
          h('span', { class: 'spacer' }),
          h('button', { class: 'btn', onclick: () => { m.close(); answer('once'); } }, 'Connect once'),
          h('button', { class: 'btn primary', onclick: () => { m.close(); answer('trust'); } }, 'Trust and connect'),
        ],
    });
    return;
  }

  if (kind === 'password' || kind === 'passphrase') {
    const input = h('input', { type: 'password', autocomplete: 'off' });
    const submit = () => { m.close(); answer(input.value); };
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter') submit(); });
    m = openModal({
      title: kind === 'password' ? `Password for ${who}` : 'Key passphrase',
      desc: kind === 'passphrase' ? (payload.retry ? 'That passphrase did not unlock the key. Try again.' : `Your private key for ${who} is protected with a passphrase.`) : 'Used for this connection only, not saved.',
      body: h('label', { class: 'field' }, h('span', null, kind === 'password' ? 'Password' : 'Passphrase'), input),
      onCancel: () => answer(null),
      foot: [
        h('button', { class: 'btn', onclick: () => { m.close(); answer(null); } }, 'Cancel'),
        h('button', { class: 'btn primary', onclick: submit }, 'Connect'),
      ],
    });
    return;
  }

  if (kind === 'keyboard-interactive') {
    const inputs = payload.prompts.map((p) => h('input', { type: p.echo ? 'text' : 'password', autocomplete: 'one-time-code' }));
    const submit = () => { m.close(); answer(inputs.map((i) => i.value)); };
    inputs.forEach((inp) => inp.addEventListener('keydown', (e) => { if (e.key === 'Enter') submit(); }));
    m = openModal({
      title: payload.name || `Sign in to ${who}`,
      desc: payload.instructions || 'The server is asking for the following.',
      body: payload.prompts.map((p, i) => h('label', { class: 'field' }, h('span', null, p.prompt.replace(/:\s*$/, '')), inputs[i])),
      onCancel: () => answer(null),
      foot: [
        h('button', { class: 'btn', onclick: () => { m.close(); answer(null); } }, 'Cancel'),
        h('button', { class: 'btn primary', onclick: submit }, 'Continue'),
      ],
    });
    return;
  }
  answer(null);
}

// ---------------------------------------------------------------------------
// data loading

async function refreshServers() {
  state.servers = await api.call('servers:list');
  if (state.selected && !serverById(state.selected)) state.selected = null;
  renderDeck();
}

async function start() {
  const st = await api.call('lock:status');
  if (st.locked) showLock();
  else await init();
}

async function init() {
  state.started = true;
  updatePhoneButton();
  const [info, settings, snippets, connected] = await Promise.all([
    api.call('app:info'), api.call('settings:get'), api.call('snippets:list'), api.call('ssh:connected'),
  ]);
  state.info = info;
  state.settings = settings;
  state.snippets = snippets;
  for (const id of connected) state.status[id] = { state: 'connected' };
  applyTheme();
  await refreshServers();
  const recent = [...state.servers].sort((a, b) => (b.lastUsedAt || 0) - (a.lastUsedAt || 0))[0];
  if (recent) select(recent.id); else renderMain();
}

function applyTheme() {
  const t = state.settings.theme;
  if (t === 'light' || t === 'dark') document.documentElement.dataset.theme = t;
  else delete document.documentElement.dataset.theme;
  for (const v of Object.values(state.views)) for (const sh of shellsOf(v)) sh.term.options.theme = termTheme();
}

// ---------------------------------------------------------------------------
// deck (server list)

function renderDeck() {
  const list = document.getElementById('server-list');
  list.textContent = '';
  const q = state.query.trim().toLowerCase();
  const servers = state.servers
    .filter((s) => !q || [s.name, s.host, s.username, s.group].some((v) => (v || '').toLowerCase().includes(q)))
    .sort((a, b) => a.name.localeCompare(b.name));

  if (!state.servers.length) {
    list.append(h('p', { class: 'muted', style: { padding: '10px', fontSize: '13px' } }, 'No servers yet.'));
    return;
  }
  if (!servers.length) {
    list.append(h('p', { class: 'muted', style: { padding: '10px', fontSize: '13px' } }, `Nothing matches “${state.query}”.`));
    return;
  }
  const groups = new Map();
  for (const s of servers) {
    const g = s.group || '';
    if (!groups.has(g)) groups.set(g, []);
    groups.get(g).push(s);
  }
  const names = [...groups.keys()].sort((a, b) => (a === '') - (b === '') || a.localeCompare(b));
  const hasGroups = names.some((n) => n);
  for (const g of names) {
    if (hasGroups) list.append(h('div', { class: 'group-name' }, g || 'Other'));
    for (const s of groups.get(g)) {
      const st = statusOf(s.id);
      list.append(h('button', {
        class: `slot${state.selected === s.id ? ' active' : ''}`,
        style: s.color ? { '--slot-color': s.color } : null,
        title: `${s.username}@${s.host}:${s.port}`,
        onclick: () => select(s.id),
        ondblclick: () => connect(s.id).catch(() => {}),
        oncontextmenu: (e) => { e.preventDefault(); serverMenu(e.currentTarget, s); },
      },
      h('span', { class: 'slot-name' }, s.name),
      h('span', { class: `dot ${st}`, title: st }),
      h('span', { class: 'slot-addr' }, `${s.username}@${s.host}${s.port !== 22 ? `:${s.port}` : ''}`)));
    }
  }
}

function serverMenu(anchor, s) {
  const connected = statusOf(s.id) === 'connected';
  showMenu(anchor, [
    connected
      ? { label: 'Disconnect', run: () => disconnect(s.id) }
      : { label: 'Connect', run: () => connect(s.id).catch(() => {}) },
    { label: 'Edit…', run: () => editServer(s) },
    { label: 'Duplicate', run: async () => { try { const c = await api.call('servers:duplicate', s.id); await refreshServers(); select(c.id); } catch (e) { showError(e); } } },
    '-',
    { label: 'Delete', danger: true, run: () => deleteServer(s) },
  ]);
}

async function deleteServer(s) {
  const ok = await confirmDialog({ title: `Delete ${s.name}?`, desc: 'The server, its saved credentials and its command history are removed from this computer. Nothing changes on the server itself.', confirm: 'Delete server', danger: true });
  if (!ok) return;
  try {
    const v = state.views[s.id];
    if (v) for (const sh of shellsOf(v)) { if (!sh.exited && sh.shellId) api.call('shell:close', sh.shellId).catch(() => null); sh.term.dispose(); }
    if (v && v.browser && v.browser.wrap) v.browser.wrap.remove();
    delete state.views[s.id];
    await api.call('servers:delete', s.id);
    if (state.selected === s.id) state.selected = null;
    await refreshServers();
    renderMain();
  } catch (e) { showError(e); }
}

function select(id) {
  state.selected = id;
  renderDeck();
  renderMain();
  refreshHealthIfStale(id);
  api.call('history:get', id).then((hist) => {
    view(id).history = hist;
    if (state.selected === id && view(id).tab === 'run') renderHistory();
  });
}

// ---------------------------------------------------------------------------
// connection

async function connect(id) {
  if (statusOf(id) === 'connected') return;
  try {
    await api.call('ssh:connect', id);
  } catch (err) {
    if (err.code !== 'CANCELLED') showError(err, `Could not connect to ${(serverById(id) || {}).name || 'server'}`);
    throw err;
  }
}

async function disconnect(id) {
  await api.call('ssh:disconnect', id);
}

api.on('status', ({ serverId, state: st, message }) => {
  state.status[serverId] = { state: st, message };
  if (st !== 'connected') delete healthBy[serverId];
  else if (state.selected === serverId) setTimeout(() => refreshHealth(serverId), 0);
  const v = state.views[serverId];
  if (st === 'disconnected' && v) {
    v.files.entries = [];
    v.files.loading = false;
  }
  renderDeck();
  if (state.selected === serverId) {
    renderHeader();
    if (v && v.tab === 'terminal' && st === 'disconnected') renderPane();
    if (v && v.tab === 'files' && (st === 'connected' || st === 'disconnected') && !v.editor) renderPane();
    if (v && v.tab === 'browser' && (st === 'connected' || st === 'disconnected')) renderPane();
  }
  // A new connection gets a new tunnel; point the server's browser at it.
  if (st === 'connected' && v && v.browser && v.browser.wv) api.call('browser:open', serverId).catch(() => {});
});

// ---------------------------------------------------------------------------
// main area

// Focus mode: in the Browser tab, hide the sidebar, server header and tabs so
// the page gets the whole window. Other tabs always show the normal layout.
let slotObserver = null;

function applyFocusMode() {
  const v = state.selected && state.views[state.selected];
  document.body.classList.toggle('focus-browser', Boolean(state.focusMode && v && v.tab === 'browser'));
}

function toggleFocusMode() {
  state.focusMode = !state.focusMode;
  renderMain();
  requestAnimationFrame(placeBrowsers);
  toast(state.focusMode ? `Focus mode. ${MOD}+Shift+F shows the sidebar and tabs again.` : 'Sidebar and tabs are back.');
}

function renderMain() {
  applyFocusMode();
  const main = document.getElementById('main');
  main.textContent = '';
  const s = serverById(state.selected);
  if (!s) {
    main.append(h('div', { class: 'empty' }, h('div', { class: 'empty-inner' },
      state.servers.length
        ? [h('h2', null, 'Pick a server'), h('p', null, 'Choose one from the list to run commands, open a terminal or edit files.')]
        : [
          h('h2', null, 'Add your first server'),
          h('p', null, 'Hostdeck keeps your servers on this computer. Add one by hand, or import the hosts from your SSH config and your Vagrant machines.'),
          h('div', { class: 'actions' },
            h('button', { class: 'btn primary', onclick: () => editServer() }, 'Add server'),
            h('button', { class: 'btn', onclick: () => importServers('ssh') }, 'Import servers')),
        ])));
    placeBrowsers();
    return;
  }
  const v = view(s.id);
  main.append(
    h('header', { class: 'host-head', id: 'host-head' }),
    h('div', { class: 'tabs', role: 'tablist' },
      ['run', 'terminal', 'files', 'browser', 'docker'].map((t, i) => h('button', {
        class: 'tab', role: 'tab', 'aria-selected': String(v.tab === t),
        onclick: () => setTab(t),
      }, { run: 'Run', terminal: 'Terminal', files: 'Files', browser: 'Browser', docker: 'Docker' }[t], h('kbd', null, `${MOD}${isMac ? '' : '+'}${i + 1}`)))),
    h('section', { class: 'pane', id: 'pane' }),
  );
  renderHeader();
  renderPane();
}

function setTab(tab) {
  const v = view(state.selected);
  if (v.tab === tab) return;
  v.tab = tab;
  renderMain();
}

function renderHeader() {
  const el = document.getElementById('host-head');
  const s = serverById(state.selected);
  if (!el || !s) return;
  const st = statusOf(s.id);
  const msg = state.status[s.id] && state.status[s.id].message;
  const jump = s.jumpId && serverById(s.jumpId);
  el.textContent = '';
  el.append(
    h('div', { class: 'host-title' },
      h('div', { class: 'title-row' },
        h('h1', null, s.name),
        s.group ? h('span', { class: 'group-chip', title: `Group: ${s.group}` }, s.group) : null),
      h('div', { class: 'addr' }, `${s.username}@${s.host}:${s.port}`, jump ? h('span', { class: 'muted' }, `  via ${jump.name}`) : null,
        s.startDir ? h('button', { class: 'app-dir', title: 'App folder: open it in Files', onclick: () => { setTab('files'); loadDir(s.id, s.startDir); } }, s.startDir) : null)),
    h('div', {
      class: 'health', id: 'health', hidden: true, role: 'button', tabindex: '0',
      onclick: () => refreshHealth(s.id, true),
      onkeydown: (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); refreshHealth(s.id, true); } },
    }),
    h('div', { class: 'host-actions' },
      h('span', { class: `state-pill ${st}`, title: msg || '' }, h('span', { class: 'dot' }),
        { connected: 'Connected', connecting: 'Connecting…', error: 'Failed', disconnected: 'Not connected' }[st]),
      st === 'connected'
        ? h('button', { class: 'btn small', onclick: () => disconnect(s.id) }, 'Disconnect')
        : h('button', { class: 'btn small', disabled: st === 'connecting', onclick: () => connect(s.id).catch(() => {}) }, 'Connect'),
      h('button', { class: 'icon-btn', title: 'Server options', 'aria-label': 'Server options', onclick: (e) => serverMenu(e.currentTarget, s) }, icon(ICONS.more))),
  );
  renderHealth();
}

// ---------------------------------------------------------------------------
// Server health strip: disk, memory, load and uptime for the selected server,
// read about every 30 seconds while it is connected. Never connects by itself.

const HEALTH_EVERY = 30000;
const healthBy = {}; // serverId -> { data, at, loading, unsupported }

function fmtUptime(sec) {
  const d = Math.floor(sec / 86400);
  const hr = Math.floor((sec % 86400) / 3600);
  const min = Math.floor((sec % 3600) / 60);
  if (d >= 1) return `${d} day${d === 1 ? '' : 's'}`;
  if (hr >= 1) return `${hr} h ${min} min`;
  return `${Math.max(1, min)} min`;
}

function renderHealth() {
  const el = document.getElementById('health');
  const id = state.selected;
  if (!el) return;
  el.textContent = '';
  const hs = healthBy[id];
  if (statusOf(id) !== 'connected' || !hs || !hs.data) { el.hidden = true; return; }
  el.hidden = false;
  const d = hs.data;
  const level = (p) => (p >= 90 ? 'bad' : p >= 80 ? 'warn' : '');
  const updated = `Updated ${new Date(hs.at).toLocaleTimeString()}. Click to refresh.`;
  const stat = (cls, label, value, { pct, extra, tip }) => h('div', { class: `stat ${cls}`, title: `${tip}\n${updated}` },
    h('span', { class: 'stat-label' }, label),
    h('span', { class: 'stat-value' }, value,
      pct !== undefined ? h('span', { class: 'bar' }, h('i', { style: { width: `${Math.min(100, Math.max(2, pct))}%` } })) : null,
      extra ? h('span', { class: 'stat-extra' }, extra) : null));

  if (d.disk) {
    el.append(stat(`disk ${level(d.disk.percent)}`, d.disk.mount === '/' ? 'Disk' : `Disk ${d.disk.mount}`, `${d.disk.percent}%`, {
      pct: d.disk.percent,
      tip: `${fmtBytes(d.disk.used)} used of ${fmtBytes(d.disk.total)} on ${d.disk.mount}, ${fmtBytes(d.disk.available)} free`,
    }));
  }
  if (d.memory) {
    const swap = d.swap ? (d.swap.total ? `Swap: ${fmtBytes(d.swap.used)} used of ${fmtBytes(d.swap.total)}` : 'No swap') : '';
    el.append(stat(`memory ${level(d.memory.percent)}`, 'Memory', `${d.memory.percent}%`, {
      pct: d.memory.percent,
      tip: `${fmtBytes(d.memory.used)} used of ${fmtBytes(d.memory.total)}, ${fmtBytes(d.memory.available)} available${swap ? `\n${swap}` : ''}`,
    }));
  }
  if (d.load) {
    const per = d.cpus ? d.load[0] / d.cpus : 0;
    el.append(stat(`load ${per >= 2 ? 'bad' : per >= 1 ? 'warn' : ''}`, 'Load', d.load[0].toFixed(2), {
      extra: d.cpus ? `${d.cpus} CPU${d.cpus === 1 ? '' : 's'}` : '',
      tip: `Load average over 1, 5 and 15 minutes: ${d.load.map((n) => n.toFixed(2)).join(', ')}${d.cpus ? ` on ${d.cpus} CPU${d.cpus === 1 ? '' : 's'}` : ''}`,
    }));
  }
  if (d.uptimeSec !== null) {
    el.append(stat('uptime', 'Up', fmtUptime(d.uptimeSec), {
      tip: `Running since ${new Date(hs.at - d.uptimeSec * 1000).toLocaleString()}`,
    }));
  }
  el.setAttribute('aria-label', `Server health. ${[...el.querySelectorAll('.stat')].map((x) => x.textContent).join(', ')}. Press to refresh.`);
}

async function refreshHealth(id, force = false) {
  const hs = healthBy[id] || (healthBy[id] = {});
  if (hs.loading || statusOf(id) !== 'connected' || (hs.unsupported && !force)) return;
  hs.loading = true;
  try {
    const data = await api.call('ssh:health', id);
    if (data.uptimeSec === null && !data.load && !data.memory && !data.disk) hs.unsupported = true;
    else { hs.data = data; hs.at = Date.now(); hs.unsupported = false; }
  } catch (_) {
    // Keep the last values; the next round tries again.
  } finally {
    hs.loading = false;
  }
  if (state.selected === id) renderHealth();
}

function refreshHealthIfStale(id) {
  const hs = healthBy[id];
  if (id && statusOf(id) === 'connected' && (!hs || !hs.at || Date.now() - hs.at > HEALTH_EVERY - 2000)) refreshHealth(id);
}

setInterval(() => {
  if (document.visibilityState === 'visible') refreshHealthIfStale(state.selected);
}, 5000);
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') refreshHealthIfStale(state.selected);
});

function renderPane() {
  const pane = document.getElementById('pane');
  if (!pane) return;
  pane.textContent = '';
  const v = view(state.selected);
  if (v.tab === 'run') renderRun(pane);
  else if (v.tab === 'terminal') renderTerminal(pane);
  else if (v.tab === 'files') renderFiles(pane);
  else if (v.tab === 'docker') renderDocker(pane);
  else renderBrowser(pane);
  placeBrowsers();
}

// ---------------------------------------------------------------------------
// Run tab

function renderRun(pane) {
  const id = state.selected;
  const s = serverById(id);
  const v = view(id);

  const ta = h('textarea', {
    id: 'cmd', rows: 1, spellcheck: false, placeholder: `Type a command, then ${MOD}+Enter`, 'aria-label': 'Command',
    oninput: () => { v.draft = ta.value; autosize(); },
    onkeydown: (e) => {
      if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); runCommand(); }
      if (e.key === 'ArrowUp' && !ta.value && v.history[0]) { e.preventDefault(); ta.value = v.history[0]; v.draft = ta.value; autosize(); }
    },
  });
  ta.value = v.draft;
  const autosize = () => { ta.style.height = 'auto'; ta.style.height = `${Math.min(ta.scrollHeight, 220)}px`; };

  const running = v.runs.some((r) => r.running);
  const runBtn = h('button', { class: 'btn primary', id: 'run-btn', onclick: runCommand, disabled: running }, icon(ICONS.play), 'Run');

  const cwd = h('input', { type: 'text', value: v.cwd || '', placeholder: s.startDir || '~ (home)', spellcheck: false, oninput: () => { v.cwd = cwd.value; }, 'aria-label': 'Working directory' });
  const keep = h('input', { type: 'checkbox', checked: v.keepOpen, onchange: () => { v.keepOpen = keep.checked; } });

  const snippets = h('div', { class: 'snippets' },
    state.snippets.map((sn) => h('span', { class: 'chip', title: sn.command },
      h('span', { onclick: () => { ta.value = sn.command; v.draft = sn.command; autosize(); ta.focus(); } }, sn.name),
      h('button', { class: 'x', title: 'Remove snippet', 'aria-label': `Remove ${sn.name}`, onclick: async () => { await api.call('snippets:delete', sn.id); state.snippets = await api.call('snippets:list'); renderPane(); } }, '×'))),
    h('button', { class: 'text-btn', onclick: saveSnippet }, state.snippets.length ? 'Save as snippet' : 'Save this command as a snippet'));

  pane.append(
    h('div', { class: 'composer' },
      h('div', { class: 'cmd-box' }, h('span', { class: 'prompt-sign' }, '$'), ta, runBtn),
      h('div', { class: 'composer-row' },
        h('label', { class: 'cwd' }, 'Run in', cwd),
        h('label', { class: 'check', title: 'Leave the connection open after the command finishes, so the next one starts instantly' }, keep, 'Keep connection open'),
        h('span', { class: 'spacer' }),
        v.runs.length ? h('button', { class: 'text-btn', onclick: () => { v.runs = v.runs.filter((r) => r.running); renderPane(); } }, 'Clear output') : null),
      snippets),
    h('div', { class: 'run-body' },
      h('div', { class: 'runs', id: 'runs' }, v.runs.length ? v.runs.map((r) => r.el) : h('div', { class: 'empty-dir' }, 'Output from your commands shows up here.')),
      h('aside', { class: 'history', id: 'history' })),
  );
  renderHistory();
  setTimeout(() => { autosize(); ta.focus(); }, 0);
}

function renderHistory() {
  const el = document.getElementById('history');
  if (!el) return;
  const id = state.selected;
  const v = view(id);
  el.textContent = '';
  el.append(h('h2', null, 'Recent commands', v.history.length ? h('button', { class: 'text-btn', style: { fontSize: '12px' }, onclick: async () => { await api.call('history:clear', id); v.history = []; renderHistory(); } }, 'Clear') : null));
  if (!v.history.length) el.append(h('div', { class: 'none' }, 'Commands you run on this server are listed here.'));
  for (const c of v.history.slice(0, 40)) {
    el.append(h('button', {
      class: 'hist', title: c,
      onclick: () => { const ta = document.getElementById('cmd'); ta.value = c; v.draft = c; ta.dispatchEvent(new Event('input')); ta.focus(); },
      ondblclick: () => { const ta = document.getElementById('cmd'); ta.value = c; v.draft = c; runCommand(); },
    }, c));
  }
}

async function saveSnippet() {
  const ta = document.getElementById('cmd');
  const command = ta.value.trim();
  if (!command) { toast('Type a command first, then save it as a snippet.'); ta.focus(); return; }
  const name = await inputDialog({ title: 'Save snippet', desc: command, label: 'Name', value: command.split(/\s+/).slice(0, 3).join(' '), mono: false });
  if (name === null) return;
  await api.call('snippets:save', { name, command });
  state.snippets = await api.call('snippets:list');
  renderPane();
}

function makeRunEl(run) {
  run.pre = h('pre', { class: 'waiting' });
  run.foot = h('div', { class: 'run-foot' });
  run.stopBtn = h('button', { class: 'btn small', onclick: () => api.call('exec:cancel', run.runId) }, icon(ICONS.stop), 'Stop');
  run.el = h('article', { class: 'run' },
    h('div', { class: 'run-head' }, h('code', { title: run.command }, run.command),
      run.cwd ? h('span', { class: 'muted mono', style: { fontSize: '12px' } }, run.cwd) : null,
      h('button', { class: 'icon-btn', title: 'Copy output', 'aria-label': 'Copy output', onclick: () => { navigator.clipboard.writeText(run.pre.textContent); toast('Output copied.'); } }, icon(ICONS.copy)),
      h('button', { class: 'icon-btn', title: 'Run again', 'aria-label': 'Run again', onclick: () => runCommand(run.command) }, icon(ICONS.refresh))),
    run.pre, run.foot);
  updateRunFoot(run);
}

function updateRunFoot(run) {
  run.foot.textContent = '';
  if (run.running) {
    run.foot.append(h('span', null, 'Running…'), h('span', { class: 'spacer' }), run.stopBtn);
    return;
  }
  run.pre.classList.remove('waiting');
  if (run.error) {
    run.foot.append(h('span', { class: 'code-bad' }, run.error));
    return;
  }
  const ok = run.code === 0;
  run.foot.append(
    h('span', { class: ok ? 'code-ok' : 'code-bad' }, run.signal ? `Stopped (${run.signal})` : run.code === null ? 'Stopped' : `Exit ${run.code}`),
    h('span', null, fmtDuration(run.durationMs)),
    h('span', null, new Date(run.startedAt).toLocaleTimeString()),
  );
}

async function runCommand(preset) {
  const id = state.selected;
  const v = view(id);
  const ta = document.getElementById('cmd');
  const command = (typeof preset === 'string' ? preset : ta.value).trim();
  if (!command) { ta && ta.focus(); return; }
  if (state.settings.confirmDangerous && RISKY.test(command)) {
    const ok = await confirmDialog({
      title: 'Run this command?',
      desc: `It looks destructive. It will run on ${serverById(id).name} exactly as typed.`,
      extra: h('code', { class: 'fingerprint' }, command),
      confirm: 'Run anyway',
      danger: true,
    });
    if (!ok) return;
  }

  const srv = serverById(id);
  const run = { runId: crypto.randomUUID(), command, cwd: v.cwd.trim() || (srv && srv.startDir) || '', running: true, startedAt: Date.now(), size: 0 };
  makeRunEl(run);
  runsById.set(run.runId, run);
  v.runs.unshift(run);
  for (const old of v.runs.splice(MAX_RUNS)) runsById.delete(old.runId);
  if (typeof preset !== 'string' && ta) { ta.value = ''; v.draft = ''; }
  if (state.selected === id && v.tab === 'run') renderPane();

  const wasConnected = statusOf(id) === 'connected';
  try {
    await connect(id);
    await api.call('exec:run', id, command, { runId: run.runId, cwd: run.cwd });
    v.history = await api.call('history:get', id);
  } catch (err) {
    run.running = false;
    run.error = err.code === 'CANCELLED' ? 'Connection cancelled' : err.message;
    updateRunFoot(run);
  } finally {
    const busy = v.runs.some((r) => r.running) || anyShellOpen(v) || v.editor || (v.browser && v.browser.wv && !v.browser.start);
    if (!wasConnected && !v.keepOpen && !busy && statusOf(id) === 'connected') await disconnect(id);
    if (state.selected === id && v.tab === 'run') {
      const btn = document.getElementById('run-btn');
      if (btn) btn.disabled = v.runs.some((r) => r.running);
      renderHistory();
    }
  }
}

api.on('exec:data', ({ runId, stream, data }) => {
  const other = streamsById.get(runId);
  if (other) {
    if (data) other.data(data, stream);
    return;
  }
  const run = runsById.get(runId);
  if (!run || !data) return;
  if (run.size > MAX_RUN_OUTPUT) return;
  run.size += data.length;
  const atBottom = run.pre.scrollHeight - run.pre.scrollTop - run.pre.clientHeight < 30;
  if (stream === 'stderr') run.pre.append(h('span', { class: 'err' }, data));
  else run.pre.append(document.createTextNode(data));
  if (run.size > MAX_RUN_OUTPUT) run.pre.append(h('span', { class: 'err' }, '\n[Output truncated at 2 MB. Redirect to a file for full output.]\n'));
  if (atBottom) run.pre.scrollTop = run.pre.scrollHeight;
});

api.on('exec:exit', ({ runId, code, signal, durationMs }) => {
  const other = streamsById.get(runId);
  if (other) {
    other.exit({ code, signal, durationMs });
    return;
  }
  const run = runsById.get(runId);
  if (!run) return;
  Object.assign(run, { running: false, code, signal, durationMs });
  updateRunFoot(run);
  const btn = document.getElementById('run-btn');
  const v = state.views[state.selected];
  if (btn && v) btn.disabled = v.runs.some((r) => r.running);
});

// ---------------------------------------------------------------------------
// Terminal tab

function termTheme() {
  const css = getComputedStyle(document.documentElement);
  const g = (n) => css.getPropertyValue(n).trim();
  return { background: g('--sunken'), foreground: g('--text'), cursor: g('--amber'), cursorAccent: g('--sunken'), selectionBackground: 'rgba(242,185,80,0.3)' };
}

// A server can have several terminal sessions: its own shell, and shells
// inside Docker containers. They show as small tabs above the terminal.

function shellsOf(v) {
  if (!v.shells) v.shells = [];
  return v.shells;
}

function activeShell(v) {
  const list = shellsOf(v);
  return list.find((s) => s.key === v.activeShell) || list[list.length - 1] || null;
}

function anyShellOpen(v) {
  return shellsOf(v).some((s) => !s.exited);
}

function renderTerminal(pane) {
  const id = state.selected;
  const v = view(id);
  const st = statusOf(id);
  const list = shellsOf(v);

  if (!list.length) {
    pane.append(h('div', { class: 'empty' }, h('div', { class: 'empty-inner' },
      h('h2', null, 'Interactive terminal'),
      h('p', null, 'A full shell on the server, for editors like vim, long-running tasks and anything that needs input. Open a shell inside a container from the Docker tab.'),
      h('div', { class: 'actions' }, h('button', { class: 'btn primary', disabled: st === 'connecting', onclick: () => openShell(id) }, st === 'connected' ? 'Open terminal' : 'Connect and open terminal')))));
    return;
  }
  const cur = activeShell(v);
  const sessionTabs = h('div', { class: 'term-tabs', role: 'tablist', 'aria-label': 'Terminal sessions' },
    list.map((s) => h('div', { class: `term-tab${s === cur ? ' on' : ''}${s.exited ? ' ended' : ''}` },
      h('button', { class: 'term-tab-name', role: 'tab', 'aria-selected': String(s === cur), title: s.container ? `Shell in container ${s.container}` : 'Shell on the server', onclick: () => { v.activeShell = s.key; renderPane(); } },
        s.container ? icon(DOCKER_ICON) : null, s.title),
      h('button', { class: 'term-tab-x', 'aria-label': `Close ${s.title}`, title: 'Close', onclick: () => closeShellSession(id, s) }, '×'))),
    h('button', { class: 'icon-btn term-add', title: 'New server shell', 'aria-label': 'New server shell', onclick: () => openShell(id) }, '+'));
  pane.append(
    h('div', { class: 'term-bar' },
      sessionTabs,
      h('span', { class: 'spacer' }),
      cur.exited
        ? h('button', { class: 'btn small', onclick: () => { closeShellSession(id, cur, true); openShell(id, { container: cur.container }); } }, 'Start new session')
        : h('button', { class: 'btn small', onclick: () => api.call('shell:close', cur.shellId) }, 'End session')),
    h('div', { class: 'term-wrap' }, cur.el),
  );
  requestAnimationFrame(() => { fitShell(v); cur.term.focus(); });
}

const shellsById = new Map();

function closeShellSession(id, s, quiet = false) {
  const v = view(id);
  if (!s.exited && s.shellId) api.call('shell:close', s.shellId).catch(() => null);
  if (s.shellId) shellsById.delete(s.shellId);
  s.term.dispose();
  v.shells = shellsOf(v).filter((x) => x !== s);
  if (v.activeShell === s.key) v.activeShell = v.shells.length ? v.shells[v.shells.length - 1].key : null;
  if (!quiet && state.selected === id && v.tab === 'terminal') renderPane();
}

async function openShell(id, { container = '' } = {}) {
  const v = view(id);
  try {
    await connect(id);
  } catch (_) { return; }
  const el = h('div', { class: 'term-host' });
  const term = new Terminal({ fontFamily: "'IBM Plex Mono', monospace", fontSize: 13, lineHeight: 1.2, cursorBlink: true, scrollback: 5000, theme: termTheme(), allowProposedApi: false });
  const fit = new FitAddon();
  term.loadAddon(fit);
  const sameName = shellsOf(v).filter((s) => s.container === container).length;
  const base = container || 'Shell';
  const s = { key: `t${Date.now()}${Math.random().toString(36).slice(2, 6)}`, title: sameName ? `${base} ${sameName + 1}` : base, container, shellId: null, term, fit, el, exited: false };
  shellsOf(v).push(s);
  v.activeShell = s.key;
  if (state.selected === id) {
    if (v.tab !== 'terminal') setTab('terminal');
    else renderPane();
  }
  term.open(el);
  try { fit.fit(); } catch (_) { /* not visible yet */ }
  try {
    const { shellId } = await api.call('shell:open', id, { cols: term.cols, rows: term.rows, container });
    s.shellId = shellId;
    shellsById.set(shellId, { v, s });
    term.onData((d) => api.writeShell(shellId, d));
    term.onResize(({ cols, rows }) => api.call('shell:resize', shellId, cols, rows));
    term.attachCustomKeyEventHandler((e) => {
      // Let Ctrl/Cmd+Shift+C / V copy and paste like other terminals.
      if (e.type === 'keydown' && (e.ctrlKey || e.metaKey) && e.shiftKey && e.code === 'KeyC') {
        navigator.clipboard.writeText(term.getSelection());
        return false;
      }
      if (e.type === 'keydown' && (e.ctrlKey || e.metaKey) && e.shiftKey && e.code === 'KeyV') {
        navigator.clipboard.readText().then((t) => api.writeShell(shellId, t));
        return false;
      }
      return true;
    });
    term.focus();
  } catch (err) {
    showError(err, container ? `Could not open a shell in ${container}` : 'Could not open a terminal');
    closeShellSession(id, s);
  }
}

function fitShell(v) {
  const s = activeShell(v);
  if (!s || !s.el.isConnected) return;
  try { s.fit.fit(); } catch (_) { /* hidden */ }
}
window.addEventListener('resize', () => {
  const v = state.views[state.selected];
  if (v && v.tab === 'terminal') fitShell(v);
});

api.on('shell:data', ({ shellId, data }) => {
  const e = shellsById.get(shellId);
  if (e) e.s.term.write(data);
});
api.on('shell:exit', ({ shellId }) => {
  const e = shellsById.get(shellId);
  shellsById.delete(shellId);
  if (!e) return;
  e.s.exited = true;
  e.s.term.write('\r\n\x1b[2m[session ended]\x1b[0m\r\n');
  if (state.views[state.selected] === e.v && e.v.tab === 'terminal') renderPane();
});

// ---------------------------------------------------------------------------
// Docker tab: containers on the server with health and resource use, grouped
// by Compose project. Shell opens a terminal inside a container.

const DOCKER_ICON = '<rect x="3" y="11" width="5" height="5" rx="0.8"/><rect x="9.5" y="11" width="5" height="5" rx="0.8"/><rect x="16" y="11" width="5" height="5" rx="0.8"/><rect x="9.5" y="4.5" width="5" height="5" rx="0.8"/><path d="M3 19.5h18"/>';
const DOCKER_STALE_MS = 15000;
const DOCKER_AUTO_MS = 10000;

function dockerState(id) {
  const v = view(id);
  if (!v.docker) v.docker = { data: null, loading: false, error: '', at: 0, filter: '', showStopped: true, auto: false, busy: {} };
  return v.docker;
}

async function loadDocker(id, { connectFirst = false } = {}) {
  const d = dockerState(id);
  if (d.loading) return;
  if (statusOf(id) !== 'connected') {
    if (!connectFirst) return;
    try { await connect(id); } catch (_) { return; }
  }
  d.loading = true;
  d.error = '';
  refreshDockerPane(id);
  try {
    d.data = await api.call('docker:list', id);
    d.at = Date.now();
  } catch (err) {
    d.error = err.message;
  } finally {
    d.loading = false;
    refreshDockerPane(id);
  }
}

function refreshDockerPane(id) {
  if (state.selected === id && view(id).tab === 'docker') renderPane();
}

// Auto-refresh only while the Docker tab of the selected server is visible.
setInterval(() => {
  const id = state.selected;
  if (!id || document.visibilityState !== 'visible') return;
  const v = state.views[id];
  if (!v || v.tab !== 'docker' || !v.docker || !v.docker.auto) return;
  if (statusOf(id) === 'connected' && Date.now() - v.docker.at >= DOCKER_AUTO_MS) loadDocker(id);
}, 2000);

function containerTone(c) {
  if (c.health === 'unhealthy') return 'bad';
  if (c.state === 'running' && c.health === 'starting') return 'warn';
  if (c.state === 'running') return 'ok';
  if (c.state === 'restarting' || c.state === 'paused') return 'warn';
  if (c.state === 'exited' && !/^Exited \(0\)/.test(c.status)) return 'bad';
  return 'off';
}

function usageBar(percent) {
  const p = Math.max(0, Math.min(100, percent || 0));
  return h('span', { class: `bar${p >= 90 ? ' hot' : p >= 80 ? ' warm' : ''}`, 'aria-hidden': 'true' }, h('i', { style: { width: `${p}%` } }));
}

async function dockerAction(id, c, action) {
  if (action !== 'start') {
    const verb = action === 'stop' ? 'Stop' : 'Restart';
    const ok = await confirmDialog({
      title: `${verb} ${c.name}?`,
      desc: action === 'stop'
        ? 'The container stops until you start it again. Anything it serves is offline meanwhile.'
        : 'The container stops and starts again. Anything it serves is offline for a moment.',
      confirm: verb,
      danger: action === 'stop',
    });
    if (!ok) return;
  }
  const d = dockerState(id);
  d.busy[c.id] = action;
  refreshDockerPane(id);
  try {
    await api.call('docker:action', id, action, c.name || c.id);
    toast(`${c.name}: ${action === 'start' ? 'started' : action === 'stop' ? 'stopped' : 'restarted'}.`);
  } catch (err) {
    showError(err, `Could not ${action} ${c.name}`);
  } finally {
    delete d.busy[c.id];
    loadDocker(id);
  }
}

const LOG_SINCE = [['', 'Any time'], ['10m', 'Last 10 minutes'], ['1h', 'Last hour'], ['6h', 'Last 6 hours'], ['1d', 'Last 24 hours']];
const MAX_LOG_TEXT = 2 * 1024 * 1024;

function showLogs(id, c) {
  const name = c.name || c.id;
  let lines = 100;
  let since = '';
  let text = '';
  let follow = null; // run id while live
  let renderQueued = false;
  let stoppedByUs = false;
  const pre = h('pre', { class: 'logs mono', tabindex: '0' }, 'Loading…');
  const status = h('span', { class: 'muted small' });
  const search = h('input', { type: 'search', placeholder: 'Search the log', 'aria-label': 'Search the log', class: 'logs-search' });
  const linesSel = h('select', { 'aria-label': 'Lines', onchange: () => { lines = Number(linesSel.value); reload(); } },
    [100, 300, 1000, 5000].map((n) => h('option', { value: String(n), selected: n === lines }, `Last ${n} lines`)));
  const sinceSel = h('select', { 'aria-label': 'Time range', onchange: () => { since = sinceSel.value; reload(); } },
    LOG_SINCE.map(([v, label]) => h('option', { value: v }, label)));
  const liveBtn = h('button', { class: 'btn small', 'aria-pressed': 'false', title: 'Keep showing new lines as they are written' }, 'Follow');

  const render = () => {
    renderQueued = false;
    const atBottom = pre.scrollHeight - pre.scrollTop - pre.clientHeight < 40;
    const qtext = search.value.trim().toLowerCase();
    let shown = text;
    if (qtext) {
      const all = text.split('\n');
      const hits = all.filter((l) => l.toLowerCase().includes(qtext));
      shown = hits.join('\n');
      status.textContent = `${hits.length} of ${all.length - (text.endsWith('\n') ? 1 : 0)} lines match${follow ? ' · following' : ''}`;
    } else {
      status.textContent = follow ? 'Following new lines…' : '';
    }
    pre.textContent = shown.trim() ? shown : (qtext ? 'No lines match.' : 'No log output.');
    if (atBottom || !qtext) pre.scrollTop = pre.scrollHeight;
  };
  const queueRender = () => {
    if (!renderQueued) {
      renderQueued = true;
      requestAnimationFrame(render);
    }
  };
  search.addEventListener('input', queueRender);

  const stopFollow = () => {
    if (!follow) return;
    stoppedByUs = true;
    api.call('exec:cancel', follow).catch(() => {});
    streamsById.delete(follow);
    follow = null;
    liveBtn.setAttribute('aria-pressed', 'false');
    liveBtn.classList.remove('primary');
    queueRender();
  };
  const startFollow = () => {
    const runId = crypto.randomUUID();
    follow = runId;
    stoppedByUs = false;
    text = '';
    liveBtn.setAttribute('aria-pressed', 'true');
    liveBtn.classList.add('primary');
    pre.textContent = 'Loading…';
    streamsById.set(runId, {
      data: (data) => {
        text += data;
        if (text.length > MAX_LOG_TEXT) text = text.slice(text.length - MAX_LOG_TEXT / 2);
        queueRender();
      },
      exit: () => {
        if (follow !== runId) return;
        follow = null;
        streamsById.delete(runId);
        liveBtn.setAttribute('aria-pressed', 'false');
        liveBtn.classList.remove('primary');
        if (!stoppedByUs) text += '\n[Stopped following: the container stopped or the connection closed.]\n';
        queueRender();
      },
    });
    api.call('docker:follow', id, name, { lines, since }, runId).catch((err) => {
      streamsById.delete(runId);
      follow = null;
      text = err.message;
      queueRender();
    });
    queueRender();
  };
  liveBtn.addEventListener('click', () => (follow ? stopFollow() : startFollow()));

  const load = async () => {
    pre.textContent = 'Loading…';
    try {
      text = await api.call('docker:logs', id, name, { lines, since });
    } catch (err) {
      text = err.message;
    }
    render();
    pre.scrollTop = pre.scrollHeight;
  };
  const reload = () => {
    if (follow) {
      stopFollow();
      startFollow();
    } else load();
  };

  const restart = async () => {
    stopFollow();
    await dockerAction(id, c, 'restart');
    setTimeout(load, 800);
  };
  const clear = async () => {
    if (!await clearLogs(id, c)) return;
    const wasLive = Boolean(follow);
    stopFollow();
    text = '';
    if (wasLive) startFollow();
    else load();
  };

  let m;
  const close = () => { stopFollow(); m.close(); };
  m = openModal({
    title: `Logs: ${name}`,
    wide: true,
    onCancel: stopFollow,
    body: h('div', null,
      h('div', { class: 'logs-bar' },
        linesSel, sinceSel, liveBtn,
        h('button', { class: 'btn small', onclick: reload }, 'Refresh'),
        search,
        h('span', { class: 'spacer' }),
        h('button', { class: 'btn small', onclick: () => { navigator.clipboard.writeText(pre.textContent); toast('Logs copied.'); } }, 'Copy'),
        h('button', { class: 'btn small', onclick: restart }, 'Restart'),
        h('button', { class: 'btn small danger', onclick: clear }, 'Clear logs')),
      h('div', { class: 'logs-status' }, status),
      pre),
    foot: [h('button', { class: 'btn primary', onclick: close }, 'Close')],
  });
  load();
}

/** Ask, then empty a container's log. Resolves true when cleared. */
async function clearLogs(id, c) {
  const name = c.name || c.id;
  const ok = await confirmDialog({
    title: `Clear the logs of ${name}?`,
    desc: c.state === 'running'
      ? 'Everything Docker kept from this container\'s output is deleted, including rotated files. This cannot be undone. The container is stopped while its log is emptied and started again right after, so it is offline for a moment: Docker reads a log emptied under a running container wrongly until it restarts.'
      : 'Everything Docker kept from this container\'s output is deleted, including rotated files. This cannot be undone.',
    confirm: 'Clear logs',
    danger: true,
  });
  if (!ok) return false;
  try {
    const r = await api.call('docker:clearLogs', id, name);
    if (r.ok) toast(`${name}: logs cleared.`);
    else showError(new Error(r.message), `Could not clear the logs of ${name}`);
    return r.ok;
  } catch (err) {
    showError(err, `Could not clear the logs of ${name}`);
    return false;
  }
}

const MARK_RE = /@@hostdeck-docker@@([^\n]*)\n?/g;

/** Pull a container's image and update it, with the output in a dialog. */
async function updateContainer(id, c) {
  const name = c.name || c.id;
  const compose = Boolean(c.project && c.service && c.workingDir);
  const ok = await confirmDialog({
    title: compose ? `Pull and update ${c.service}?` : `Pull the image of ${name}?`,
    desc: compose
      ? `Hostdeck pulls ${c.image} with Docker Compose in ${c.workingDir}. If the image changed, only this service is recreated (docker compose up -d --no-deps ${c.service}); it is offline for a moment. If nothing changed, nothing is restarted.`
      : `Hostdeck pulls the latest ${c.image}. This container was not started by Docker Compose, so Hostdeck cannot recreate it with the same settings: when a newer image arrives, recreate the container the way you created it.`,
    confirm: compose ? 'Pull and update' : 'Pull image',
  });
  if (!ok) return;
  const runId = crypto.randomUUID();
  const pre = h('pre', { class: 'logs mono' });
  const result = h('div', { class: 'update-result muted' }, 'Pulling…');
  let out = '';
  const d = dockerState(id);
  d.busy[c.id] = 'update';
  refreshDockerPane(id);
  const m = openModal({
    title: compose ? `Update ${c.service}` : `Pull ${c.image}`,
    wide: true,
    body: h('div', null, result, pre),
    foot: [h('button', { class: 'btn primary', onclick: () => m.close() }, 'Close')],
  });
  streamsById.set(runId, {
    data: (data) => {
      out += data;
      pre.textContent = out.replace(MARK_RE, '');
      pre.scrollTop = pre.scrollHeight;
    },
    exit: () => {},
  });
  try {
    const info = await api.call('docker:update', id, {
      name, id: c.id, image: c.image, project: c.project, service: c.service, workingDir: c.workingDir, configFiles: c.configFiles || [],
    }, runId);
    const outcome = (/@@hostdeck-docker@@(uptodate|updated|pulled|nocompose)/.exec(out) || [])[1];
    const msg = {
      uptodate: ['ok', 'Already up to date: no newer image, nothing was restarted.'],
      updated: ['ok', `Updated: ${c.service} now runs the new image.`],
      pulled: ['warn', 'A newer image was downloaded. Recreate the container to use it.'],
      nocompose: ['bad', 'Docker Compose is not installed on the server, so the service cannot be updated.'],
    }[outcome] || (info.code === 0 ? ['ok', 'Done.'] : ['bad', `Failed with exit code ${info.code}. See the output below.`]);
    result.className = `update-result ${msg[0]}`;
    result.textContent = msg[1];
    if (outcome === 'updated') toast(`${c.service} updated.`);
  } catch (err) {
    result.className = 'update-result bad';
    result.textContent = err.message;
  } finally {
    streamsById.delete(runId);
    delete d.busy[c.id];
    loadDocker(id);
  }
}

function portChips(id, c) {
  return c.ports.filter((p) => p.published && p.proto === 'tcp').map((p) => h('button', {
    class: 'chip mono',
    title: `Open http://localhost:${p.hostPort} in the Browser tab (port ${p.hostPort} on the server goes to ${p.port} in the container)`,
    onclick: () => { setTab('browser'); goTo(id, `localhost:${p.hostPort}`); },
  }, p.hostPort === p.port ? String(p.port) : `${p.hostPort}→${p.port}`));
}

function containerRow(id, c, server) {
  const d = dockerState(id);
  const tone = containerTone(c);
  const running = c.state === 'running';
  const busy = d.busy[c.id];
  const u = c.usage;
  const more = h('button', { class: 'icon-btn', title: 'More', 'aria-label': `More actions for ${c.name}`, disabled: Boolean(busy) }, icon(ICONS.more || '<circle cx="5" cy="12" r="1.5"/><circle cx="12" cy="12" r="1.5"/><circle cx="19" cy="12" r="1.5"/>'));
  more.addEventListener('click', () => showMenu(more, [
    running ? { label: 'Restart', run: () => dockerAction(id, c, 'restart') } : { label: 'Start', run: () => dockerAction(id, c, 'start') },
    ...(running ? [{ label: 'Stop', danger: true, run: () => dockerAction(id, c, 'stop') }] : []),
    '-',
    { label: c.project && c.service && c.workingDir ? 'Pull image and update' : 'Pull latest image', run: () => updateContainer(id, c) },
    { label: 'Clear logs', danger: true, run: () => clearLogs(id, c) },
    '-',
    { label: 'Copy container ID', run: () => { navigator.clipboard.writeText(c.id); toast('Container ID copied.'); } },
    { label: 'Copy name', run: () => { navigator.clipboard.writeText(c.name); toast('Name copied.'); } },
  ]));
  const healthBadge = c.health ? h('span', { class: `badge ${c.health === 'healthy' ? 'ok' : c.health === 'unhealthy' ? 'bad' : 'warn'}` }, c.health) : null;
  const statusText = c.status.replace(/\s*\((healthy|unhealthy|health: starting)\)/i, '');
  return h('div', { class: `ctr tone-${tone}`, role: 'row' },
    h('span', { class: 'ctr-dot', title: c.state, 'aria-label': c.state }),
    h('div', { class: 'ctr-name', role: 'cell' },
      h('strong', null, c.service && c.project ? c.service : c.name),
      h('span', { class: 'mono muted' }, c.image)),
    h('div', { class: 'ctr-status', role: 'cell' }, busy ? h('span', { class: 'muted' }, `${{ start: 'Starting', stop: 'Stopping', restart: 'Restarting', update: 'Updating' }[busy] || 'Working'}…`) : [statusText, ' ', healthBadge]),
    h('div', { class: 'ctr-num', role: 'cell', title: 'CPU, share of one core' }, running && u && u.cpu !== null ? [h('span', { class: 'mono' }, `${u.cpu.toFixed(1)}%`)] : h('span', { class: 'muted' }, '–')),
    h('div', { class: 'ctr-num', role: 'cell', title: u ? `Memory ${u.memUsage}` : '' }, running && u && u.memPercent !== null
      ? [h('span', { class: 'mono' }, (u.memUsage || '').split('/')[0].trim()), usageBar(u.memPercent)]
      : h('span', { class: 'muted' }, '–')),
    h('div', { class: 'ctr-ports', role: 'cell' }, portChips(id, c)),
    h('div', { class: 'ctr-actions', role: 'cell' },
      h('button', { class: 'btn small', disabled: !running || Boolean(busy), title: running ? `Open a shell inside ${c.name}` : 'Start the container to open a shell', onclick: () => openShell(id, { container: c.name || c.id }) }, 'Shell'),
      h('button', { class: 'btn small', onclick: () => showLogs(id, c) }, 'Logs'),
      more));
}

function renderDocker(pane) {
  const id = state.selected;
  const server = serverById(id);
  const d = dockerState(id);
  const st = statusOf(id);

  if (st !== 'connected' && !d.data) {
    pane.append(h('div', { class: 'empty' }, h('div', { class: 'empty-inner' },
      h('h2', null, 'Docker containers'),
      h('p', null, 'See every container on the server with its health, CPU and memory, read its logs, and open a shell inside it.'),
      h('div', { class: 'actions' }, h('button', { class: 'btn primary', disabled: st === 'connecting', onclick: () => loadDocker(id, { connectFirst: true }) }, 'Connect and list containers')))));
    return;
  }
  if (st === 'connected' && !d.loading && (!d.data || Date.now() - d.at > DOCKER_STALE_MS) && !d.error) {
    setTimeout(() => loadDocker(id), 0);
  }

  const data = d.data;
  const all = data && data.status === 'ok' ? data.containers : [];
  const running = all.filter((c) => c.state === 'running').length;
  const unhealthy = all.filter((c) => c.health === 'unhealthy').length;
  const stopped = all.length - running;

  const filter = h('input', {
    type: 'search', class: 'mono-input', placeholder: 'Filter containers', value: d.filter, 'aria-label': 'Filter containers',
    oninput: () => { d.filter = filter.value; drawList(); },
  });
  const showStopped = h('input', { type: 'checkbox', checked: d.showStopped, onchange: () => { d.showStopped = showStopped.checked; drawList(); } });
  const auto = h('input', { type: 'checkbox', checked: d.auto, onchange: () => { d.auto = auto.checked; } });
  const when = d.at ? new Date(d.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }) : '';

  pane.append(h('div', { class: 'docker-bar' },
    h('button', { class: 'btn small', disabled: d.loading || st === 'connecting', onclick: () => loadDocker(id, { connectFirst: true }) }, d.loading ? 'Refreshing…' : 'Refresh'),
    h('span', { class: 'muted docker-when' }, d.loading ? '' : when ? `Updated ${when}` : ''),
    data && data.status === 'ok' ? h('span', { class: 'docker-sum' },
      h('span', { class: 'pill ok' }, `${running} running`),
      stopped ? h('span', { class: 'pill' }, `${stopped} stopped`) : null,
      unhealthy ? h('span', { class: 'pill bad' }, `${unhealthy} unhealthy`) : null) : null,
    h('span', { class: 'spacer' }),
    h('label', { class: 'check' }, auto, 'Auto-refresh'),
    h('label', { class: 'check' }, showStopped, 'Show stopped'),
    filter));

  const list = h('div', { class: 'docker-list' });
  pane.append(list);

  function drawList() {
    list.textContent = '';
    if (d.error) {
      list.append(h('p', { class: 'relay-state bad', style: { margin: '16px' } }, d.error));
      return;
    }
    if (!data) {
      list.append(h('p', { class: 'muted', style: { margin: '16px' } }, 'Reading containers…'));
      return;
    }
    if (data.status !== 'ok') {
      list.append(h('div', { class: 'empty' }, h('div', { class: 'empty-inner' },
        h('h2', null, data.status === 'missing' ? 'Docker not found' : 'No access to Docker'),
        h('p', null, data.message),
        data.detail ? h('p', { class: 'mono muted', style: { fontSize: '12px' } }, data.detail) : null)));
      return;
    }
    const q = d.filter.trim().toLowerCase();
    const shown = all.filter((c) => (d.showStopped || c.state === 'running')
      && (!q || `${c.name} ${c.image} ${c.project} ${c.service}`.toLowerCase().includes(q)));
    if (!all.length) {
      list.append(h('p', { class: 'muted', style: { margin: '16px' } }, 'No containers on this server.'));
      return;
    }
    if (!shown.length) {
      list.append(h('p', { class: 'muted', style: { margin: '16px' } }, 'No containers match.'));
      return;
    }
    const groups = new Map();
    for (const c of shown) {
      const key = c.project || '';
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(c);
    }
    const keys = [...groups.keys()].sort((a, b) => (a === '') - (b === '') || a.localeCompare(b));
    const appDir = server && server.startDir ? server.startDir.replace(/\/+$/, '') : '';
    for (const key of keys) {
      const items = groups.get(key);
      const dir = items.find((c) => c.workingDir) ? items.find((c) => c.workingDir).workingDir : '';
      const isApp = appDir && dir && dir.replace(/\/+$/, '') === appDir;
      list.append(h('div', { class: 'ctr-group' },
        h('div', { class: 'ctr-group-head' },
          h('strong', null, key || 'Other containers'),
          isApp ? h('span', { class: 'badge ok' }, 'App folder') : null,
          dir ? h('button', { class: 'text-btn mono', title: 'Open this folder in Files', onclick: () => { setTab('files'); loadDir(id, dir); } }, dir) : null),
        h('div', { class: 'ctr-table', role: 'table', 'aria-label': key || 'Other containers' }, items.map((c) => containerRow(id, c, server)))));
    }
  }
  drawList();
}

// ---------------------------------------------------------------------------
// Browser tab: web pages loaded through the server's SSH connection.
// Each server's <webview> lives in #browser-layer (outside the re-rendered
// pane, so pages survive tab switches) and is positioned over the pane's slot.

const browsersByServer = () => Object.entries(state.views).filter(([, v]) => v.browser);
const TUNNEL_ERROR_WINDOW = 4000;

function normalizeAddress(input) {
  let text = String(input || '').trim();
  if (!text) return null;
  if (/^\d{1,5}$/.test(text)) text = `localhost:${text}`;
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) {
    const port = (text.match(/^[^/]*:(\d+)/) || [])[1];
    text = `${['443', '8443', '9443'].includes(port) ? 'https' : 'http'}://${text}`;
  }
  try {
    const u = new URL(text);
    if (!/^https?:$/.test(u.protocol)) return null;
    return u.href;
  } catch (_) {
    return null;
  }
}

function browserState(id) {
  const v = view(id);
  if (!v.browser) {
    v.browser = { wrap: null, wv: null, partition: null, url: '', title: '', loading: false, ready: false, error: null, cert: null, tunnelError: null, ports: null, portsError: null, start: true, address: '' };
  }
  return v.browser;
}

function renderBrowser(pane) {
  const id = state.selected;
  const s = serverById(id);
  const b = browserState(id);
  const st = statusOf(id);

  const address = h('input', {
    class: 'address', id: 'address', type: 'text', spellcheck: false, autocomplete: 'off',
    value: b.start ? b.address : b.url, placeholder: 'localhost:8080', 'aria-label': 'Address',
    onkeydown: (e) => {
      if (e.key === 'Enter') { e.preventDefault(); goTo(id, address.value); }
      if (e.key === 'Escape') { address.value = b.start ? b.address : b.url; address.blur(); }
    },
    oninput: () => { if (b.start) b.address = address.value; },
    onfocus: () => address.select(),
  });
  const can = (fn) => Boolean(b.wv && b.ready && !b.start && b.wv[fn]());
  const toolbar = h('div', { class: 'browser-bar' },
    h('button', { class: 'icon-btn', title: 'Back (Alt+←)', 'aria-label': 'Back', disabled: !can('canGoBack'), onclick: () => b.wv.goBack() }, icon(ICONS.back)),
    h('button', { class: 'icon-btn', title: 'Forward (Alt+→)', 'aria-label': 'Forward', disabled: !can('canGoForward'), onclick: () => b.wv.goForward() }, icon(ICONS.forward)),
    b.loading
      ? h('button', { class: 'icon-btn', title: 'Stop', 'aria-label': 'Stop', onclick: () => b.wv.stop() }, icon(ICONS.close))
      : h('button', { class: 'icon-btn', title: `Reload (${MOD}+R)`, 'aria-label': 'Reload', disabled: b.start || !b.wv, onclick: () => reloadBrowser(id) }, icon(ICONS.refresh)),
    h('div', { class: 'address-box' },
      h('span', { class: 'via', title: `Pages load through ${s.name}. localhost is the server.` }, `via ${s.name}`), address,
      h('button', {
        class: `key-btn${b.logins && b.logins.length ? ' has' : ''}`, id: 'key-btn', type: 'button',
        hidden: b.start || !((b.logins && b.logins.length) || b.hasLoginForm),
        title: 'Saved passwords for this site', 'aria-label': 'Saved passwords for this site',
        onclick: (e) => loginMenu(e.currentTarget, id),
      }, icon(KEY_ICON), h('span', { class: 'key-count' }, b.logins && b.logins.length ? String(b.logins.length) : ''))),
    h('button', {
      class: `icon-btn${state.focusMode ? ' on' : ''}`, 'aria-pressed': String(Boolean(state.focusMode)),
      title: state.focusMode ? `Show the sidebar and tabs (${MOD}+Shift+F)` : `Give the page the whole window (${MOD}+Shift+F)`,
      'aria-label': state.focusMode ? 'Exit focus mode' : 'Focus mode', onclick: toggleFocusMode,
    }, icon(state.focusMode ? ICONS.collapse : ICONS.expand)),
    h('button', { class: 'icon-btn', title: 'Browser options', 'aria-label': 'Browser options', onclick: (e) => browserMenu(e.currentTarget, id) }, icon(ICONS.more)));
  pane.append(toolbar, h('div', { class: 'browser-progress', hidden: !b.loading }));
  if (b.savePrompt && st === 'connected' && !b.start) pane.append(renderSaveBar(id));

  const slot = h('div', { class: 'browser-slot', id: 'browser-slot' });
  if (slotObserver) slotObserver.disconnect();
  slotObserver = new ResizeObserver(() => placeBrowsers());
  slotObserver.observe(slot);
  pane.append(slot);

  if (st !== 'connected') {
    b.overlay = true;
    slot.append(h('div', { class: 'empty' }, h('div', { class: 'empty-inner' },
      h('h2', null, b.wv && !b.start ? `Disconnected from ${s.name}` : 'Browse from the server'),
      h('p', null, b.wv && !b.start
        ? 'Pages load through the SSH connection, so the browser needs it. Reconnect to carry on where you were.'
        : 'Open web pages as if you were on the server. localhost is the server itself, so admin tools that are not open to the internet, like phpMyAdmin or pgAdmin, work here.'),
      h('div', { class: 'actions' }, h('button', { class: 'btn primary', disabled: st === 'connecting', onclick: () => reconnectBrowser(id) }, b.wv && !b.start ? 'Reconnect' : 'Connect')))));
  } else if (b.start) {
    b.overlay = true;
    slot.append(renderStartPage(id));
  } else if (b.cert || b.error) {
    b.overlay = true;
    slot.append(renderBrowserError(id));
  } else {
    b.overlay = false;
  }
  placeBrowsers();
  if (b.start && st === 'connected') setTimeout(() => { if (document.activeElement === document.body) address.focus(); }, 0);
}

function renderStartPage(id) {
  const s = serverById(id);
  const b = browserState(id);
  if (b.ports === null && !b.portsLoading) loadPorts(id);
  const chips = b.portsLoading && !b.ports
    ? h('p', { class: 'muted' }, 'Looking for listening ports…')
    : b.portsError
      ? h('p', { class: 'muted' }, 'Could not list the ports on this server. Type an address above instead.')
      : !b.ports || !b.ports.length
        ? h('p', { class: 'muted' }, 'No web ports found. Type an address above if you know where the service listens.')
        : h('div', { class: 'port-list' }, b.ports.map((p) => {
          const label = `${p.host}:${p.port}`;
          return h('button', { class: 'port', onclick: () => goTo(id, label) },
            h('span', { class: 'mono' }, label),
            h('span', { class: 'muted' }, { 80: 'web server', 443: 'web server (HTTPS)', 3000: 'often Grafana or a Node app', 5050: 'often pgAdmin', 8080: 'often phpMyAdmin or an app', 8443: 'web (HTTPS)', 9000: 'often Portainer', 9090: 'often Prometheus or Cockpit' }[p.port] || ''));
        }));
  return h('div', { class: 'browser-start' },
    h('h2', null, `Browse from ${s.name}`),
    h('p', { class: 'muted' }, 'Type an address in the bar above. Pages load through the SSH connection, so localhost and private addresses are the ones the server sees.'),
    h('div', { class: 'section-row' },
      h('h3', null, `Listening on ${s.name}`),
      h('button', { class: 'text-btn', onclick: () => loadPorts(id) }, 'Refresh')),
    chips);
}

async function loadPorts(id) {
  const b = browserState(id);
  b.portsLoading = true;
  try {
    b.ports = await api.call('browser:ports', id);
    b.portsError = null;
  } catch (err) {
    b.portsError = err.message;
    b.ports = [];
  } finally {
    b.portsLoading = false;
  }
  if (state.selected === id && view(id).tab === 'browser' && b.start) renderPane();
}

function friendlyLoadError(b, err) {
  let host = '';
  try { host = new URL(err.url).host; } catch (_) { /* ignore */ }
  const recent = b.tunnelError && Date.now() - b.tunnelError.at < TUNNEL_ERROR_WINDOW ? b.tunnelError.message : null;
  if (recent) return { title: `Could not open ${host || 'the page'}`, text: recent };
  const code = err.code;
  if ([-102, -120, -130].includes(code)) return { title: `Nothing answered on ${host}`, text: `No service accepted the connection on ${host} from the server. Check it is running and the port is right.` };
  if (code === -105 || code === -137) return { title: `Unknown address ${host}`, text: 'The server could not find that address. Check the spelling, or use localhost or an IP address.' };
  if (code === -118 || code === -7) return { title: `${host} took too long`, text: 'The page did not respond in time.' };
  if (code === -100 || code === -101) return { title: `${host} closed the connection`, text: 'The service may expect HTTPS (try https://) or plain HTTP (try http://).' };
  if (code === -107) return { title: `${host} does not speak HTTPS here`, text: 'Try the same address with http:// instead.' };
  return { title: `Could not open ${host || 'the page'}`, text: err.description || `Error ${code}` };
}

function renderBrowserError(id) {
  const b = browserState(id);
  if (b.cert) {
    return h('div', { class: 'empty' }, h('div', { class: 'empty-inner' },
      h('h2', null, `${b.cert.host} has an untrusted certificate`),
      h('p', null, 'Internal tools often use a self-signed certificate. Traffic still goes through your SSH connection, but the certificate cannot prove which service you reached.'),
      h('p', { class: 'muted mono', style: { fontSize: '12px' } }, b.cert.error),
      h('div', { class: 'actions' },
        h('button', { class: 'btn', onclick: () => { b.cert = null; b.error = null; if (b.wv && b.wv.canGoBack()) b.wv.goBack(); else showStart(id); } }, 'Go back'),
        h('button', { class: 'btn primary', onclick: async () => {
          await api.call('browser:allowCert', id, b.cert.host);
          const url = b.cert.url;
          b.cert = null;
          b.error = null;
          b.wv.loadURL(url);
          renderPane();
        } }, `Continue to ${b.cert.host}`))));
  }
  const msg = friendlyLoadError(b, b.error);
  return h('div', { class: 'empty' }, h('div', { class: 'empty-inner' },
    h('h2', null, msg.title),
    h('p', null, msg.text),
    h('p', { class: 'muted mono', style: { fontSize: '12px' } }, b.error.url),
    h('div', { class: 'actions' },
      h('button', { class: 'btn primary', onclick: () => reloadBrowser(id) }, 'Try again'),
      h('button', { class: 'btn', onclick: () => showStart(id) }, 'Back to start'))));
}

function showStart(id) {
  const b = browserState(id);
  b.start = true;
  b.address = '';
  b.error = null;
  b.cert = null;
  b.ports = null;
  if (state.selected === id) renderPane();
}

function browserMenu(anchor, id) {
  const b = browserState(id);
  showMenu(anchor, [
    { label: 'Start page', run: () => showStart(id) },
    { label: 'Copy address', run: () => { navigator.clipboard.writeText(b.url || ''); toast('Address copied.'); } },
    { label: 'Zoom in', run: () => zoomPage(id, 1) },
    { label: 'Zoom out', run: () => zoomPage(id, -1) },
    { label: `Actual size${b.wv && b.ready && Math.abs(b.wv.getZoomFactor() - 1) > 0.01 ? ` (now ${Math.round(b.wv.getZoomFactor() * 100)}%)` : ''}`, run: () => zoomPage(id, 0) },
    { label: state.focusMode ? 'Exit focus mode' : 'Focus mode', run: toggleFocusMode },
    { label: 'Full screen (F11)', run: () => api.call('app:fullscreen') },
    '-',
    { label: 'Developer tools', run: () => { if (b.wv && b.ready) b.wv.openDevTools(); } },
    '-',
    { label: 'Clear cookies and site data', danger: true, run: async () => {
      const ok = await confirmDialog({ title: 'Clear browsing data?', desc: `Cookies, saved sign-ins and cache for pages opened through ${serverById(id).name} are removed. You will need to sign in to those tools again.`, confirm: 'Clear data', danger: true });
      if (!ok) return;
      await api.call('browser:clearData', id);
      toast('Browsing data cleared.');
      if (b.wv && !b.start) reloadBrowser(id);
    } },
  ]);
}

async function reconnectBrowser(id) {
  const b = browserState(id);
  try {
    await connect(id);
    await api.call('browser:open', id);
  } catch (_) {
    return;
  }
  if (b.wv && !b.start) reloadBrowser(id);
  else if (state.selected === id) renderPane();
}

const PAGE_ZOOM = [0.5, 0.67, 0.75, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3];
function zoomPage(id, dir) {
  const b = browserState(id);
  if (!b.wv || !b.ready) return;
  const cur = b.wv.getZoomFactor();
  const next = dir === 0 ? 1 : dir > 0
    ? (PAGE_ZOOM.find((z) => z > cur + 0.001) || PAGE_ZOOM[PAGE_ZOOM.length - 1])
    : ([...PAGE_ZOOM].reverse().find((z) => z < cur - 0.001) || PAGE_ZOOM[0]);
  b.wv.setZoomFactor(next);
  toast(`Page zoom ${Math.round(next * 100)}%`);
}

function reloadBrowser(id) {
  const b = browserState(id);
  if (!b.wv) return;
  const url = (b.error && b.error.url) || b.url;
  b.error = null;
  b.cert = null;
  if (url) b.wv.loadURL(url); else b.wv.reload();
  if (state.selected === id) renderPane();
}

async function goTo(id, input) {
  const url = normalizeAddress(input);
  if (!url) { toast('Type an address like localhost:8080 or http://10.0.0.5:5050.', 'error', 'Not a web address.'); return; }
  const b = browserState(id);
  try {
    await connect(id);
    const { partition } = await api.call('browser:open', id);
    b.partition = partition;
  } catch (err) {
    if (err.code !== 'CANCELLED') showError(err, 'Could not open the browser');
    return;
  }
  b.start = false;
  b.error = null;
  b.cert = null;
  b.url = url;
  if (!b.wv) createWebview(id, url);
  else b.wv.loadURL(url);
  if (state.selected === id && view(id).tab === 'browser') renderPane();
}

// ---- saved passwords for sites in the Browser tab
const KEY_ICON = '<circle cx="7.5" cy="15.5" r="4.5"/><path d="M10.7 12.3 20 3M16.5 6.5l3 3M14 9l2.5 2.5"/>';

function originOf(url) {
  try { return new URL(url).origin; } catch (_) { return ''; }
}

function updateKeyButton(id) {
  if (state.selected !== id || view(id).tab !== 'browser') return;
  const btn = document.getElementById('key-btn');
  if (!btn) return;
  const b = browserState(id);
  const n = b.logins ? b.logins.length : 0;
  btn.hidden = b.start || !(n || b.hasLoginForm);
  btn.classList.toggle('has', n > 0);
  btn.querySelector('.key-count').textContent = n ? String(n) : '';
}

async function refreshLogins(id) {
  const b = browserState(id);
  const origin = originOf(b.url);
  try {
    b.logins = origin ? await api.call('logins:list', id, origin) : [];
  } catch (_) {
    b.logins = [];
  }
  updateKeyButton(id);
}

async function onLoginFields(id, info) {
  const b = browserState(id);
  if (!info || info.origin !== originOf(b.url)) return;
  b.hasLoginForm = info.hasLogin;
  await refreshLogins(id);
  // One saved login for this site and an empty sign-in form: fill it in.
  if (info.hasLogin && b.logins.length === 1 && b.autofilledFor !== b.url) {
    b.autofilledFor = b.url;
    fillLogin(id, b.logins[0], true);
  }
}

async function fillLogin(id, login, quiet) {
  const b = browserState(id);
  const origin = originOf(b.url);
  try {
    const password = await api.call('logins:password', id, origin, login.id);
    b.wv.send('hd:fill', { origin, username: login.username, password });
    if (!quiet) toast(`Filled the saved login${login.username ? ` for ${login.username}` : ''}.`);
  } catch (err) {
    showError(err, 'Could not fill the login');
  }
}

async function onLoginCaptured(id, data) {
  const b = browserState(id);
  if (!data || !data.password || data.origin !== originOf(b.url)) return;
  let check;
  try { check = await api.call('logins:check', id, data.origin, data.username, data.password); } catch (_) { return; }
  if (check.saved || check.never) return;
  if (!check.canStore) {
    if (!state.warnedNoKeyring) {
      state.warnedNoKeyring = true;
      toast('Hostdeck cannot save this password: no system keyring is available on this computer to encrypt it.', 'error');
    }
    return;
  }
  b.savePrompt = { origin: data.origin, username: data.username, password: data.password, update: check.exists };
  if (state.selected === id && view(id).tab === 'browser') renderPane();
}

function renderSaveBar(id) {
  const b = browserState(id);
  const sp = b.savePrompt;
  const host = sp.origin.replace(/^https?:\/\//, '');
  const done = () => { b.savePrompt = null; renderPane(); };
  return h('div', { class: 'save-bar', role: 'status' },
    icon(KEY_ICON),
    h('span', { class: 'grow' },
      h('b', null, sp.update ? `Update the saved password for ${sp.username || 'this site'}?` : `Save the password for ${sp.username || 'this site'}?`),
      h('span', { class: 'muted' }, ` ${host} via ${serverById(id).name}. Stored encrypted on this computer.`)),
    h('button', { class: 'btn small', onclick: async () => { await api.call('logins:never', id, sp.origin); done(); } }, 'Never for this site'),
    h('button', { class: 'btn small', onclick: done }, 'Not now'),
    h('button', { class: 'btn small primary', onclick: async () => {
      try {
        await api.call('logins:save', id, sp.origin, sp.username, sp.password);
        toast(sp.update ? 'Saved password updated.' : 'Password saved. Use the key in the address bar to fill it next time.');
      } catch (err) {
        showError(err, 'Could not save the password');
      }
      done();
      refreshLogins(id);
    } }, sp.update ? 'Update' : 'Save'));
}

function loginMenu(anchor, id) {
  const b = browserState(id);
  const list = b.logins || [];
  const items = [];
  if (!list.length) items.push({ label: 'No saved passwords for this site yet. Sign in and Hostdeck offers to save it.', run: () => {} });
  for (const l of list) {
    const who = l.username || '(no username)';
    items.push({ label: `Fill ${who}`, run: () => fillLogin(id, l) });
  }
  if (list.length) {
    items.push('-');
    for (const l of list) {
      items.push({ label: `Copy password for ${l.username || '(no username)'}`, run: async () => {
        try {
          await navigator.clipboard.writeText(await api.call('logins:password', id, originOf(b.url), l.id));
          toast('Password copied.');
        } catch (err) { showError(err, 'Could not copy'); }
      } });
    }
  }
  items.push('-', { label: 'Manage saved passwords…', run: () => openSettings() });
  showMenu(anchor, items);
}

function createWebview(id, url) {
  const b = browserState(id);
  const wv = document.createElement('webview');
  wv.setAttribute('partition', b.partition);
  wv.setAttribute('allowpopups', '');
  wv.setAttribute('src', url);
  const wrap = h('div', { class: 'browser-view' });
  wrap.append(wv);
  document.getElementById('browser-layer').append(wrap);
  b.wv = wv;
  b.wrap = wrap;
  const refresh = () => { if (state.selected === id && view(id).tab === 'browser') renderPane(); };
  const syncBar = () => {
    if (!(state.selected === id && view(id).tab === 'browser')) return;
    const bar = document.querySelector('.browser-bar');
    if (!bar) return;
    const addr = document.getElementById('address');
    if (addr && document.activeElement !== addr && !b.start) addr.value = b.url;
    const [back, fwd] = bar.querySelectorAll('.icon-btn');
    back.disabled = !(b.ready && wv.canGoBack());
    fwd.disabled = !(b.ready && wv.canGoForward());
  };
  wv.addEventListener('dom-ready', () => { b.ready = true; syncBar(); });
  wv.addEventListener('did-start-loading', () => { b.loading = true; refresh(); });
  wv.addEventListener('did-stop-loading', () => { b.loading = false; refresh(); });
  wv.addEventListener('did-navigate', (e) => {
    b.url = e.url;
    if (!b.cert) b.error = null;
    b.hasLoginForm = false;
    b.autofilledFor = null; // each visit to a sign-in page gets filled again
    if (b.savePrompt && b.savePrompt.origin !== originOf(e.url)) b.savePrompt = null;
    syncBar();
    refreshLogins(id);
  });
  wv.addEventListener('ipc-message', (e) => {
    if (e.channel === 'hd:login') onLoginCaptured(id, e.args[0]);
    else if (e.channel === 'hd:fields') onLoginFields(id, e.args[0]);
  });
  wv.addEventListener('did-navigate-in-page', (e) => { if (e.isMainFrame) { b.url = e.url; syncBar(); } });
  wv.addEventListener('page-title-updated', (e) => { b.title = e.title; });
  wv.addEventListener('did-fail-load', (e) => {
    if (!e.isMainFrame || e.errorCode === -3) return; // -3: aborted, e.g. by a new navigation
    b.error = { code: e.errorCode, description: e.errorDescription, url: e.validatedURL };
    b.loading = false;
    refresh();
  });
}

// Keep each server's page positioned over the visible slot, hidden otherwise.
function placeBrowsers() {
  const slot = document.getElementById('browser-slot');
  const rect = slot && slot.getBoundingClientRect();
  for (const [id, v] of browsersByServer()) {
    const b = v.browser;
    if (!b.wrap) continue;
    const show = slot && state.selected === id && v.tab === 'browser' && !b.overlay;
    if (show) {
      Object.assign(b.wrap.style, { left: `${rect.left}px`, top: `${rect.top}px`, width: `${rect.width}px`, height: `${rect.height}px` });
      b.wrap.classList.add('on');
    } else {
      b.wrap.classList.remove('on');
      if (b.wrap.contains(document.activeElement)) document.activeElement.blur();
    }
  }
}
window.addEventListener('resize', placeBrowsers);

api.on('tunnel:error', ({ serverId, message }) => {
  const v = state.views[serverId];
  if (v && v.browser) v.browser.tunnelError = { message, at: Date.now() };
});
api.on('browser:cert', ({ serverId, url, host, error }) => {
  const v = state.views[serverId];
  if (!v || !v.browser) return;
  v.browser.cert = { url, host, error };
  if (state.selected === serverId && v.tab === 'browser') renderPane();
});
api.on('browser:download', ({ state: st, file, name }) => {
  if (st === 'completed') toast(h('span', null, `Downloaded ${name}. `, h('button', { class: 'text-btn', onclick: () => api.call('sftp:reveal', file) }, 'Show in folder')));
  else if (st === 'interrupted') toast(`Download of ${name} failed.`, 'error');
});
api.on('zoom', ({ target, percent }) => {
  toast(`${target === 'page' ? 'Page zoom' : 'Zoom'} ${percent}%`);
  setTimeout(placeBrowsers, 50);
});
api.on('browser:key', ({ serverId, action }) => {
  if (state.selected !== serverId) return;
  const b = state.views[serverId] && state.views[serverId].browser;
  if (action.startsWith('tab')) return setTab(['run', 'terminal', 'files', 'browser', 'docker'][Number(action.slice(3)) - 1]);
  if (!b || !b.wv) return;
  if (action === 'focus') return toggleFocusMode();
  if (action === 'address') { const a = document.getElementById('address'); if (a) a.focus(); }
  if (action === 'reload') reloadBrowser(serverId);
  if (action === 'back' && b.wv.canGoBack()) b.wv.goBack();
  if (action === 'forward' && b.wv.canGoForward()) b.wv.goForward();
});

// ---------------------------------------------------------------------------
// Files tab

function renderFiles(pane) {
  const id = state.selected;
  const v = view(id);
  if (v.editor) return renderEditor(pane);
  const st = statusOf(id);
  if (st !== 'connected') {
    pane.append(h('div', { class: 'empty' }, h('div', { class: 'empty-inner' },
      h('h2', null, 'Browse files'),
      h('p', null, 'Upload, download and edit files on the server over SFTP.'),
      h('div', { class: 'actions' }, h('button', { class: 'btn primary', disabled: st === 'connecting', onclick: () => connect(id).then(() => loadDir(id, v.files.path)).catch(() => {}) }, 'Connect and browse')))));
    return;
  }
  const f = v.files;
  const pathInput = h('input', {
    class: 'path-input', type: 'text', value: f.path || '', spellcheck: false, 'aria-label': 'Folder path',
    onkeydown: (e) => { if (e.key === 'Enter') loadDir(id, pathInput.value.trim() || '/'); },
  });
  const listEl = h('div', {
    class: 'files-list', id: 'files-list', tabindex: '0', 'aria-label': 'Files. Use the arrow keys to move, Enter to open, Backspace to go up.',
    onkeydown: (ev) => fileKeys(ev, id, listEl),
  });

  pane.append(
    h('div', { class: 'files-bar' },
      h('button', { class: 'icon-btn', title: 'Parent folder (Backspace)', 'aria-label': 'Parent folder', onclick: () => goUp(id) }, icon(ICONS.up)),
      h('button', { class: 'icon-btn', title: 'Refresh', 'aria-label': 'Refresh', onclick: () => loadDir(id, f.path) }, icon(ICONS.refresh)),
      pathInput,
      h('label', { class: 'file-search' }, icon('<circle cx="11" cy="11" r="6"/><path d="m20 20-4.2-4.2"/>'),
        h('input', {
          id: 'file-search', type: 'search', placeholder: `Search (${MOD}${isMac ? '' : '+'}F)`, value: f.filter, spellcheck: false, autocomplete: 'off', 'aria-label': 'Search files',
          oninput: (e) => { f.filter = e.target.value; f.deep = null; f.selected = null; renderFileRows(); },
          onkeydown: (e) => searchKeys(e, id),
        })),
      h('button', { class: 'btn small', onclick: (e) => showMenu(e.currentTarget, [
        { label: 'New file…', run: () => newFile(id) },
        { label: 'New folder…', run: () => newFolder(id) },
      ]) }, icon(ICONS.plus), 'New'),
      h('button', { class: 'btn small', onclick: (e) => showMenu(e.currentTarget, [
        { label: 'Upload files…', run: () => pickAndUpload(id, 'files') },
        { label: 'Upload folder…', run: () => pickAndUpload(id, 'folder') },
      ]) }, icon(ICONS.upload), 'Upload')),
    listEl,
    h('div', { class: 'transfer', id: 'transfer', hidden: true }, h('span', { id: 'transfer-label' }), h('div', { class: 'bar' }, h('i', { id: 'transfer-bar' }))),
  );

  // Drag files from the desktop to upload them here.
  let depth = 0;
  listEl.addEventListener('dragenter', (e) => { e.preventDefault(); depth += 1; listEl.classList.add('drop'); });
  listEl.addEventListener('dragover', (e) => e.preventDefault());
  listEl.addEventListener('dragleave', () => { depth -= 1; if (depth <= 0) listEl.classList.remove('drop'); });
  listEl.addEventListener('drop', (e) => {
    e.preventDefault();
    depth = 0;
    listEl.classList.remove('drop');
    const paths = [...e.dataTransfer.files].map((file) => api.pathForFile(file)).filter(Boolean);
    if (paths.length) upload(id, paths);
  });

  if (f.path === null) loadDir(id, null);
  else renderFileRows();
  // Focus the list so the arrow keys work straight away.
  setTimeout(() => { if (listEl.isConnected && (!document.activeElement || document.activeElement === document.body)) listEl.focus({ preventScroll: true }); }, 0);
}

function renderFileRows() {
  const id = state.selected;
  const v = view(id);
  const listEl = document.getElementById('files-list');
  if (!listEl) return;
  const f = v.files;
  listEl.textContent = '';
  if (f.loading && !f.entries.length) { listEl.append(h('div', { class: 'empty-dir' }, 'Loading…')); return; }
  const note = searchNote(id);
  if (note) listEl.append(note);
  if (f.deepLoading) return;
  const list = visibleEntries(f);
  if (!f.entries.length && !f.deep) { listEl.append(h('div', { class: 'empty-dir' }, 'This folder is empty. Drop files here to upload them.')); return; }
  if (!list.length) {
    listEl.append(h('div', { class: 'empty-dir' }, f.deep
      ? `Nothing below ${f.deep.dir} has “${f.deep.query}” in its name.`
      : `Nothing in this folder matches “${f.filter.trim()}”.`));
    return;
  }
  const isDir = (e) => e.type === 'dir' || (e.type === 'link' && e.linkTarget === 'dir');
  const tbody = h('tbody');
  list.forEach((e, index) => {
    const dir = isDir(e);
    const open = () => (dir ? loadDir(id, e.path) : openFile(id, e.path));
    const tr = h('tr', {
      class: `frow${f.selected === e.path ? ' sel' : ''}`,
      'data-index': String(index),
      onclick: () => selectRow(id, index, false),
      ondblclick: open,
      oncontextmenu: (ev) => { ev.preventDefault(); fileMenu(ev.currentTarget.querySelector('.act button'), id, e, dir); },
    },
    h('td', { class: 'name', title: e.rel || e.name }, icon(dir ? ICONS.dir : e.type === 'link' ? ICONS.link : ICONS.file, `ico${dir ? ' dir' : ''}`),
      e.rel && e.rel.includes('/') ? h('span', { class: 'muted' }, e.rel.slice(0, e.rel.length - e.name.length)) : null, e.name),
    h('td', { class: 'num' }, dir ? '' : fmtBytes(e.size)),
    h('td', { class: 'num' }, fmtDate(e.mtime)),
    h('td', { class: 'perm' }, e.mode === undefined ? '' : fmtMode(e.mode, e.type)),
    h('td', { class: 'act' }, h('button', { class: 'icon-btn', 'aria-label': `Actions for ${e.name}`, onclick: (ev) => { ev.stopPropagation(); fileMenu(ev.currentTarget, id, e, dir); } }, icon(ICONS.more))));
    tbody.append(tr);
  });
  listEl.append(h('table', { class: 'files' },
    h('thead', null, h('tr', null, h('th', null, 'Name'), h('th', null, 'Size'), h('th', null, 'Modified'), h('th', null, 'Permissions'), h('th', null, ''))),
    tbody));
  const sel = listEl.querySelector('tr.frow.sel');
  if (sel) sel.scrollIntoView({ block: 'nearest' });
}

const isDirEntry = (e) => e.type === 'dir' || (e.type === 'link' && e.linkTarget === 'dir');

// ---- search: filter the folder as you type, or search subfolders on the server
function visibleEntries(f) {
  if (f.deep) return f.deep.results;
  const q = f.filter.trim().toLowerCase();
  return q ? f.entries.filter((e) => e.name.toLowerCase().includes(q)) : f.entries;
}

function searchNote(id) {
  const f = view(id).files;
  const q = f.filter.trim();
  if (f.deepLoading) return h('div', { class: 'search-note' }, h('span', null, `Searching below ${f.path} for “${q}”…`));
  if (f.deep) {
    const n = f.deep.results.length;
    return h('div', { class: 'search-note' },
      h('span', null, `${n} result${n === 1 ? '' : 's'} for “${f.deep.query}” in ${f.deep.dir} and its subfolders${f.deep.truncated ? ', showing the first ones' : ''}`),
      h('button', { class: 'text-btn', onclick: () => clearFileSearch(id, true) }, 'Back to folder'));
  }
  if (!q) return null;
  const n = visibleEntries(f).length;
  return h('div', { class: 'search-note' },
    h('span', null, `${n} of ${f.entries.length} in this folder match “${q}”`),
    h('button', { class: 'text-btn', onclick: () => searchSubfolders(id) }, 'Search subfolders'));
}

async function searchSubfolders(id) {
  const f = view(id).files;
  const q = f.filter.trim();
  if (!q) return;
  f.deepLoading = true;
  f.deep = null;
  f.selected = null;
  renderFileRows();
  try {
    f.deep = await api.call('sftp:find', id, f.path, q);
  } catch (err) {
    showError(err, 'Search failed');
  } finally {
    f.deepLoading = false;
  }
  if (state.selected === id && view(id).tab === 'files' && !view(id).editor) {
    renderFileRows();
    const listEl = document.getElementById('files-list');
    if (listEl && f.deep && f.deep.results.length) { listEl.focus(); selectRow(id, 0); }
  }
}

function clearFileSearch(id, focusList) {
  const f = view(id).files;
  f.filter = '';
  f.deep = null;
  f.selected = null;
  const box = document.getElementById('file-search');
  if (box) box.value = '';
  renderFileRows();
  const listEl = document.getElementById('files-list');
  if (focusList && listEl) listEl.focus();
}

function searchKeys(e, id) {
  const f = view(id).files;
  const listEl = document.getElementById('files-list');
  if (e.key === 'Escape') {
    e.preventDefault();
    if (f.filter || f.deep) clearFileSearch(id, false);
    else if (listEl) listEl.focus();
  } else if (e.key === 'Enter' || e.key === 'ArrowDown') {
    e.preventDefault();
    if (e.key === 'Enter' && f.filter.trim() && !f.deep && !visibleEntries(f).length) { searchSubfolders(id); return; }
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && f.filter.trim()) { searchSubfolders(id); return; }
    if (listEl && visibleEntries(f).length) { listEl.focus(); selectRow(id, 0); }
  }
}

function selectRow(id, index, scroll = true) {
  const f = view(id).files;
  const e = visibleEntries(f)[index];
  const listEl = document.getElementById('files-list');
  if (!e || !listEl) return;
  f.selected = e.path;
  listEl.querySelectorAll('tr.frow.sel').forEach((r) => r.classList.remove('sel'));
  const tr = listEl.querySelector(`tr.frow[data-index="${index}"]`);
  if (tr) {
    tr.classList.add('sel');
    if (scroll) tr.scrollIntoView({ block: 'nearest' });
  }
}

async function goUp(id) {
  const f = view(id).files;
  const from = f.path || '/';
  if (from === '/') return;
  await loadDir(id, parentOf(from), { select: from });
}

// Keyboard navigation for the file list.
function fileKeys(ev, id, listEl) {
  if (ev.target !== listEl || ev.ctrlKey || ev.metaKey) return;
  const f = view(id).files;
  const entries = visibleEntries(f);
  const i = entries.findIndex((e) => e.path === f.selected);
  const row = listEl.querySelector('tr.frow');
  const page = Math.max(1, Math.floor(listEl.clientHeight / (row ? row.offsetHeight : 32)) - 2);
  const move = (n) => {
    ev.preventDefault();
    if (entries.length) selectRow(id, Math.max(0, Math.min(entries.length - 1, n)));
  };
  const cur = i < 0 ? -1 : i;
  const e = entries[i];
  switch (ev.key) {
    case 'ArrowDown': return move(cur + 1);
    case 'ArrowUp':
      if (ev.altKey) { ev.preventDefault(); return goUp(id); }
      return move(cur < 0 ? 0 : cur - 1);
    case 'Home': return move(0);
    case 'End': return move(entries.length - 1);
    case 'PageDown': return move(Math.max(cur, 0) + page);
    case 'PageUp': return move(Math.max(cur, 0) - page);
    case 'Enter':
    case 'ArrowRight':
      if (!e || (ev.key === 'ArrowRight' && !isDirEntry(e))) return;
      ev.preventDefault();
      return isDirEntry(e) ? loadDir(id, e.path) : openFile(id, e.path);
    case 'Backspace':
    case 'ArrowLeft':
      ev.preventDefault();
      if (f.deep || f.filter) return clearFileSearch(id, true);
      return goUp(id);
    case 'Escape':
      if (f.deep || f.filter) { ev.preventDefault(); clearFileSearch(id, true); }
      return;
    case 'Delete':
      if (e) { ev.preventDefault(); removePath(id, e, isDirEntry(e)); }
      return;
    case 'F2':
      if (e) { ev.preventDefault(); renamePath(id, e); }
      return;
    default:
      // Type a letter to jump to the next name starting with it.
      if (ev.key.length === 1 && !ev.altKey && entries.length) {
        const k = ev.key.toLowerCase();
        for (let n = 1; n <= entries.length; n += 1) {
          const j = (cur + n + entries.length) % entries.length;
          if (entries[j].name.toLowerCase().startsWith(k)) { ev.preventDefault(); return selectRow(id, j); }
        }
      }
  }
}

function fileMenu(anchor, id, e, dir) {
  showMenu(anchor, [
    dir ? { label: 'Open', run: () => loadDir(id, e.path) } : { label: 'Edit', run: () => openFile(id, e.path) },
    { label: 'Download…', run: () => download(id, e.path, dir) },
    '-',
    { label: 'Rename…', run: () => renamePath(id, e) },
    { label: 'Permissions…', run: () => chmodPath(id, e) },
    { label: 'Copy path', run: () => { navigator.clipboard.writeText(e.path); toast('Path copied.'); } },
    '-',
    { label: 'Delete', danger: true, run: () => removePath(id, e, dir) },
  ]);
}

async function loadDir(id, dir, { select = null } = {}) {
  const v = view(id);
  v.files.loading = true;
  let changed = false;
  try {
    const target = dir || (await api.call('sftp:home', id));
    const res = await api.call('sftp:list', id, target);
    changed = res.path !== v.files.path;
    const keep = !changed && v.files.entries.some((e) => e.path === v.files.selected) ? v.files.selected : null;
    v.files.path = res.path;
    v.files.entries = res.entries;
    v.files.selected = select || keep;
    if (changed) {
      v.files.filter = '';
      v.files.deep = null;
      const box = document.getElementById('file-search');
      if (box) box.value = '';
    }
  } catch (err) {
    showError(err, 'Could not open folder');
    if (v.files.path === null) v.files.path = '/';
  } finally {
    v.files.loading = false;
  }
  if (state.selected === id && v.tab === 'files' && !v.editor) {
    const input = document.querySelector('.path-input');
    if (input) input.value = v.files.path;
    const listEl = document.getElementById('files-list');
    if (listEl && changed) listEl.scrollTop = 0;
    renderFileRows();
  }
}

async function newFolder(id) {
  const v = view(id);
  const name = await inputDialog({ title: 'New folder', desc: `In ${v.files.path}`, label: 'Folder name', confirm: 'Create folder' });
  if (!name) return;
  try { await api.call('sftp:mkdir', id, joinPath(v.files.path, name)); await loadDir(id, v.files.path); } catch (e) { showError(e, 'Could not create folder'); }
}

async function newFile(id) {
  const v = view(id);
  const name = await inputDialog({ title: 'New file', desc: `In ${v.files.path}`, label: 'File name', confirm: 'Create and edit' });
  if (!name) return;
  const p = joinPath(v.files.path, name);
  if (v.files.entries.some((e) => e.path === p)) { openFile(id, p); return; }
  try {
    await api.call('sftp:write', id, p, '', {});
    await loadDir(id, v.files.path);
    openFile(id, p);
  } catch (e) { showError(e, 'Could not create file'); }
}

async function renamePath(id, e) {
  const name = await inputDialog({ title: `Rename ${e.name}`, label: 'New name', value: e.name, confirm: 'Rename' });
  if (!name || name === e.name) return;
  const v = view(id);
  try {
    await api.call('sftp:rename', id, e.path, name.startsWith('/') ? name : joinPath(parentOf(e.path), name));
    await loadDir(id, v.files.path);
  } catch (err) { showError(err, 'Could not rename'); }
}

async function chmodPath(id, e) {
  const value = await inputDialog({ title: `Permissions for ${e.name}`, desc: 'Octal mode, for example 644 for files or 755 for folders and scripts.', label: 'Mode', value: e.mode === undefined ? '' : (e.mode & 0o777).toString(8), confirm: 'Apply' });
  if (!value) return;
  if (!/^[0-7]{3,4}$/.test(value.trim())) { toast('Use an octal mode like 644 or 0755.', 'error', 'Invalid mode.'); return; }
  try { await api.call('sftp:chmod', id, e.path, value.trim()); await loadDir(id, view(id).files.path); } catch (err) { showError(err, 'Could not change permissions'); }
}

async function removePath(id, e, dir) {
  const ok = await confirmDialog({
    title: `Delete ${e.name}?`,
    desc: dir ? 'The folder and everything inside it is deleted from the server. This cannot be undone.' : 'The file is deleted from the server. This cannot be undone.',
    extra: h('code', { class: 'fingerprint' }, e.path),
    confirm: dir ? 'Delete folder' : 'Delete file',
    danger: true,
  });
  if (!ok) return;
  try { await api.call('sftp:remove', id, e.path); await loadDir(id, view(id).files.path); } catch (err) { showError(err, 'Could not delete'); }
}

async function pickAndUpload(id, kind) {
  const paths = await api.call('dialog:pickUploads', kind);
  if (paths.length) upload(id, paths);
}

async function upload(id, paths) {
  const v = view(id);
  const dir = v.files.path;
  const transferId = crypto.randomUUID();
  transfers.set(transferId, { label: `Uploading ${paths.length === 1 ? paths[0].split(/[\\/]/).pop() : `${paths.length} items`}` });
  try {
    const res = await api.call('sftp:upload', id, paths, dir, transferId);
    toast(`Uploaded ${res.files} file${res.files === 1 ? '' : 's'} (${fmtBytes(res.bytes)}) to ${dir}.`);
    if (view(id).files.path === dir) await loadDir(id, dir);
  } catch (err) {
    showError(err, 'Upload failed');
  } finally {
    transfers.delete(transferId);
    hideTransfer();
  }
}

async function download(id, remotePath, dir) {
  const transferId = crypto.randomUUID();
  transfers.set(transferId, { label: `Downloading ${remotePath.split('/').pop()}` });
  try {
    const target = await api.call('sftp:download', id, remotePath, dir, transferId);
    if (target) toast(h('span', null, 'Saved to ', h('button', { class: 'text-btn', onclick: () => api.call('sftp:reveal', target) }, target)));
  } catch (err) {
    showError(err, 'Download failed');
  } finally {
    transfers.delete(transferId);
    hideTransfer();
  }
}

function hideTransfer() {
  const el = document.getElementById('transfer');
  if (el && !transfers.size) el.hidden = true;
}

api.on('transfer', ({ transferId, transferred, total }) => {
  const t = transfers.get(transferId);
  const el = document.getElementById('transfer');
  if (!t || !el) return;
  el.hidden = false;
  document.getElementById('transfer-label').textContent = `${t.label}  ${fmtBytes(transferred)} of ${fmtBytes(total)}`;
  document.getElementById('transfer-bar').style.width = `${total ? Math.round((transferred / total) * 100) : 100}%`;
});

// ---------------------------------------------------------------------------
// Editor

async function openFile(id, path) {
  const v = view(id);
  try {
    const file = await api.call('sftp:read', id, path);
    v.editor = { path, file, instance: null, dirty: false, saving: false };
    if (state.selected === id) renderPane();
  } catch (err) {
    showError(err, `Could not open ${path.split('/').pop()}`);
  }
}

function renderEditor(pane) {
  const id = state.selected;
  const v = view(id);
  const ed = v.editor;
  const dirty = h('span', { class: 'dirty', hidden: !ed.dirty }, 'Unsaved changes');
  const saveBtn = h('button', { class: 'btn primary small', onclick: () => saveFile(id) }, 'Save');
  const host = h('div', { class: 'editor-host' });
  pane.append(h('div', { class: 'editor' },
    h('div', { class: 'editor-bar' },
      h('span', { class: 'file', title: ed.path }, ed.path),
      dirty,
      h('span', { class: 'muted', style: { fontSize: '12px' } }, `${MOD}+S to save`),
      saveBtn,
      h('button', { class: 'btn small', onclick: () => closeEditor(id) }, 'Close')),
    host));
  const content = ed.instance ? ed.instance.getValue() : ed.file.content;
  if (ed.instance) ed.instance.destroy();
  ed.instance = createEditor(host, {
    content,
    path: ed.path,
    onChange: () => { ed.dirty = true; dirty.hidden = false; },
    onSave: () => saveFile(id),
  });
  ed.dirtyEl = dirty;
  ed.instance.focus();
}

async function saveFile(id, force = false) {
  const v = view(id);
  const ed = v.editor;
  if (!ed || ed.saving) return;
  ed.saving = true;
  try {
    const res = await api.call('sftp:write', id, ed.path, ed.instance.getValue(), { expect: { mtime: ed.file.mtime, size: ed.file.size }, force });
    ed.file = { ...ed.file, ...res };
    ed.dirty = false;
    if (ed.dirtyEl) ed.dirtyEl.hidden = true;
    toast(`Saved ${ed.path.split('/').pop()}.`);
  } catch (err) {
    if (err.code === 'CONFLICT') {
      ed.saving = false;
      const ok = await confirmDialog({
        title: 'File changed on the server',
        desc: 'Someone or something modified this file after you opened it. Overwrite their changes with yours, or cancel and copy your edits somewhere safe first.',
        confirm: 'Overwrite',
        danger: true,
      });
      if (ok) return saveFile(id, true);
      return;
    }
    showError(err, 'Could not save');
  } finally {
    ed.saving = false;
  }
}

async function closeEditor(id) {
  const v = view(id);
  if (v.editor && v.editor.dirty) {
    const ok = await confirmDialog({ title: 'Discard unsaved changes?', desc: `Your edits to ${v.editor.path.split('/').pop()} will be lost.`, confirm: 'Discard changes', danger: true });
    if (!ok) return;
  }
  if (v.editor && v.editor.instance) v.editor.instance.destroy();
  v.editor = null;
  renderPane();
  loadDir(id, v.files.path);
}

// ---------------------------------------------------------------------------
// Server editor

async function editServer(existing) {
  const s = existing ? { ...existing } : { auth: 'password', port: 22, username: 'root', keepAlive: 30, color: '' };
  const security = state.info.security;
  const others = state.servers.filter((x) => x.id !== s.id);
  const form = {};

  const field = (label, input, hint) => h('label', { class: 'field' }, h('span', null, label), input, hint ? h('small', null, hint) : null);
  const text = (key, attrs = {}) => {
    const el = h('input', { type: 'text', value: s[key] ?? '', spellcheck: false, ...attrs });
    form[key] = el;
    return el;
  };

  const secret = (key, label, has) => {
    const el = h('input', { type: 'password', autocomplete: 'new-password', placeholder: has ? 'Saved. Leave empty to keep it.' : '' });
    form[key] = el;
    const clear = has ? h('button', { type: 'button', class: 'text-btn', onclick: () => { el.dataset.clear = '1'; el.placeholder = 'Will be removed on save'; clear.remove(); } }, 'Remove saved') : null;
    return h('label', { class: 'field' }, h('span', null, label), el, clear);
  };

  // Auth section
  const authBox = h('div');
  let auth = s.auth;
  const seg = h('div', { class: 'segmented', role: 'group', 'aria-label': 'Authentication' });
  const AUTH = [['password', 'Password'], ['key', 'Private key'], ['agent', 'SSH agent'], ['interactive', '2FA / prompts']];
  const drawSeg = () => {
    seg.textContent = '';
    for (const [k, label] of AUTH) seg.append(h('button', { type: 'button', 'aria-pressed': String(auth === k), onclick: () => { auth = k; drawSeg(); drawAuth(); } }, label));
  };
  const askBox = h('input', { type: 'checkbox', checked: Boolean(s.askPassword) });
  form.askPassword = askBox;

  const drawAuth = () => {
    authBox.textContent = '';
    if (auth === 'password') {
      const pw = secret('password', 'Password', s.hasPassword);
      authBox.append(h('label', { class: 'check', style: { marginBottom: '12px' } }, askBox, 'Ask for the password every time'), pw);
      const sync = () => { pw.hidden = askBox.checked; };
      askBox.onchange = sync;
      sync();
    } else if (auth === 'key') {
      const keyPath = text('keyPath', { placeholder: '~/.ssh/id_ed25519', class: 'mono-input' });
      const browse = h('button', { type: 'button', class: 'btn', onclick: async () => { const p = await api.call('dialog:pickKey'); if (p) keyPath.value = p; } }, 'Browse…');
      const paste = h('textarea', { spellcheck: false, placeholder: s.hasKeyText ? 'A pasted key is saved. Leave empty to keep it.' : '-----BEGIN OPENSSH PRIVATE KEY-----' });
      form.keyText = paste;
      authBox.append(
        field('Key file', h('div', { class: 'inline' }, keyPath, browse), 'The key file stays where it is; only its path is saved.'),
        h('details', { class: 'more', open: s.hasKeyText || undefined },
          h('summary', null, 'Paste a key instead'),
          field('Private key', paste, 'Stored encrypted on this computer. A pasted key is used instead of the key file.')),
        secret('passphrase', 'Passphrase (optional)', s.hasPassphrase),
        h('small', { class: 'muted' }, 'Leave the passphrase empty to be asked when connecting.'),
      );
    } else if (auth === 'agent') {
      const fwd = h('input', { type: 'checkbox', checked: Boolean(s.agentForward) });
      form.agentForward = fwd;
      authBox.append(h('div', { class: 'note' }, api.platform === 'win32'
        ? 'Uses the Windows OpenSSH agent, or Pageant if you set its path in Settings. Add your key with ssh-add first.'
        : 'Uses the SSH agent already running on your computer (SSH_AUTH_SOCK). Add your key with ssh-add first.'),
      h('label', { class: 'check' }, fwd, 'Forward the agent to this server'));
    } else {
      authBox.append(h('div', { class: 'note' }, 'For servers with two-factor login or custom prompts. Hostdeck shows each question the server asks when you connect.'));
    }
  };
  drawSeg();
  drawAuth();

  let color = s.color || '';
  const swatches = h('div', { class: 'swatches' });
  const drawSwatches = () => {
    swatches.textContent = '';
    for (const c of COLORS) {
      swatches.append(h('button', {
        type: 'button', class: `swatch${c ? '' : ' none'}`, style: c ? { background: c } : null,
        'aria-pressed': String(color === c), 'aria-label': c ? `Color ${c}` : 'No color',
        onclick: () => { color = c; drawSwatches(); },
      }));
    }
  };
  drawSwatches();

  const jump = h('select', null, h('option', { value: '' }, 'None (connect directly)'), others.map((o) => h('option', { value: o.id, selected: s.jumpId === o.id }, o.name)));
  form.jumpId = jump;
  const legacy = h('input', { type: 'checkbox', checked: Boolean(s.legacyAlgorithms) });
  form.legacyAlgorithms = legacy;

  const portInput = h('input', { type: 'number', min: 1, max: 65535, value: s.port || 22 });
  const body = [
    security.weak ? h('div', { class: 'note warn' }, security.encrypted
      ? 'No system keyring was found, so saved passwords are only lightly protected. Prefer an SSH key, the SSH agent or “Ask every time”.'
      : 'Secure storage is not available on this computer, so passwords and pasted keys cannot be saved. Use a key file, the SSH agent or “Ask every time”.') : null,
    h('div', { class: 'row c2' }, field('Name', text('name', { placeholder: 'prod-web' })), field('Group', text('group', { placeholder: 'Production', list: 'groups' }))),
    h('datalist', { id: 'groups' }, [...new Set(state.servers.map((x) => x.group).filter(Boolean))].map((g) => h('option', { value: g }))),
    h('div', { class: 'row addr' }, field('Host', text('host', { placeholder: '51.15.0.10 or server.example.com', class: 'mono-input' })), field('Port', portInput)),
    field('Username', text('username', { placeholder: 'ubuntu', class: 'mono-input' })),
    h('div', { class: 'field' }, h('span', null, 'Sign in with'), seg),
    authBox,
    field('App folder', text('startDir', { placeholder: '/var/www/myapp', class: 'mono-input' }), 'Where your app lives on the server. Files opens here, new terminals and commands start here, and the Docker tab marks its Compose project.'),
    h('details', { class: 'more' },
      h('summary', null, 'More options'),
      field('Jump host', jump, 'Connect through another saved server (bastion), like ProxyJump.'),
      field('Keepalive (seconds)', (() => { const el = h('input', { type: 'number', min: 0, value: s.keepAlive ?? 30 }); form.keepAlive = el; return el; })(), '0 turns it off.'),
      h('div', { class: 'field' }, h('span', null, 'Color'), swatches),
      field('Notes', (() => { const el = h('textarea', { style: { fontFamily: 'var(--sans)', fontSize: '13px', height: '70px' } }); el.value = s.notes || ''; form.notes = el; return el; })()),
      h('label', { class: 'check' }, legacy, 'Allow legacy algorithms (for old servers and network devices)')),
  ];

  let m;
  const save = async (andConnect) => {
    const val = (k) => (form[k] ? form[k].value : undefined);
    const secretVal = (k) => {
      const el = form[k];
      if (!el) return undefined;
      if (el.dataset.clear) return '';
      return el.value ? el.value : undefined;
    };
    const input = {
      id: s.id,
      name: val('name'),
      group: val('group'),
      host: val('host'),
      port: portInput.value,
      username: val('username'),
      auth,
      askPassword: auth === 'password' && askBox.checked,
      keyPath: auth === 'key' ? val('keyPath') : (s.keyPath || ''),
      jumpId: jump.value,
      startDir: val('startDir'),
      keepAlive: form.keepAlive.value,
      color,
      notes: form.notes.value,
      legacyAlgorithms: legacy.checked,
      agentForward: form.agentForward ? form.agentForward.checked : Boolean(s.agentForward),
    };
    if (auth === 'password' && !askBox.checked) input.password = secretVal('password');
    if (auth === 'key') {
      input.keyText = secretVal('keyText');
      input.passphrase = secretVal('passphrase');
    }
    if (!String(input.host || '').trim()) { toast('Enter the server address.', 'error', 'Host is required.'); form.host.focus(); return; }
    if (auth === 'key' && !input.keyPath && !input.keyText && !s.hasKeyText) { toast('Choose a key file or paste a private key.', 'error', 'Key is required.'); return; }
    try {
      const saved = await api.call('servers:save', input);
      m.close();
      await refreshServers();
      select(saved.id);
      if (andConnect) connect(saved.id).catch(() => {});
    } catch (err) { showError(err, 'Could not save server'); }
  };

  m = openModal({
    title: existing ? `Edit ${existing.name}` : 'Add server',
    body,
    wide: true,
    foot: [
      existing ? h('button', { class: 'btn danger', onclick: () => { m.close(); deleteServer(existing); } }, 'Delete') : null,
      h('span', { class: 'spacer' }),
      h('button', { class: 'btn', onclick: () => m.close() }, 'Cancel'),
      h('button', { class: 'btn', onclick: () => save(false) }, 'Save'),
      h('button', { class: 'btn primary', onclick: () => save(true) }, 'Save and connect'),
    ],
  });
  setTimeout(() => (existing ? form.name : form.host).focus(), 0);
}

// ---------------------------------------------------------------------------
// Import servers: from ~/.ssh/config, or Vagrant machines on this computer

const IMPORT_SOURCES = [
  { id: 'ssh', label: 'SSH config' },
  { id: 'vagrant', label: 'Vagrant' },
];

async function importServers(source = 'ssh') {
  let current = source;
  let checks = [];
  let loading = false;
  const body = h('div', { class: 'import' });
  const tabs = h('div', { class: 'seg', role: 'tablist' });
  const importBtn = h('button', { class: 'btn primary' }, 'Import selected');
  let m;

  const existing = () => new Set(state.servers.map((s) => `${s.host}:${s.port}:${s.username}`));
  const row = (item, label, detail, note) => {
    const dup = existing().has(`${item.host}:${item.port}:${item.username || 'root'}`);
    const box = h('input', { type: 'checkbox', checked: !dup });
    checks.push({ item, box });
    return h('label', null, box,
      h('span', { class: 'grow' }, h('strong', null, label), '  ', h('span', { class: 'mono muted', style: { fontSize: '12px' } }, detail),
        note ? h('span', { class: 'muted', style: { display: 'block', fontSize: '12px' } }, note) : null),
      dup ? h('span', { class: 'muted', style: { fontSize: '12px' } }, 'Already added') : null);
  };

  const drawTabs = () => {
    tabs.textContent = '';
    for (const s of IMPORT_SOURCES) {
      tabs.append(h('button', { class: `seg-btn${s.id === current ? ' on' : ''}`, role: 'tab', 'aria-selected': String(s.id === current), onclick: () => { if (current !== s.id) { current = s.id; load(); } } }, s.label));
    }
  };

  async function load() {
    drawTabs();
    checks = [];
    body.textContent = '';
    loading = true;
    importBtn.disabled = true;
    if (current === 'ssh') {
      let res;
      try { res = await api.call('sshconfig:read'); } catch (err) { body.append(h('p', { class: 'relay-state bad' }, `Could not read your SSH config: ${err.message}`)); return; }
      if (current !== 'ssh') return;
      if (!res.hosts.length) {
        body.append(h('p', { class: 'muted' }, `There are no Host entries in ${res.file}.`));
      } else {
        body.append(
          h('p', { class: 'muted', style: { margin: '0 0 10px', fontSize: '13px' } }, `Found ${res.hosts.length} host${res.hosts.length === 1 ? '' : 's'} in ${res.file}. Keys stay where they are; only their paths are saved.`),
          h('div', { class: 'list-box' }, res.hosts.map((hst) => row({ ...hst, name: hst.alias, username: hst.username || 'root' }, hst.alias,
            `${hst.username ? `${hst.username}@` : ''}${hst.host}:${hst.port}${hst.proxyJump ? ` via ${hst.proxyJump}` : ''}`))));
      }
    } else {
      body.append(h('p', { class: 'muted', style: { fontSize: '13px' } }, 'Looking for Vagrant machines… running machines are asked for their exact address and key, which takes a few seconds each.'));
      let res;
      try { res = await api.call('vagrant:find'); } catch (err) { body.textContent = ''; body.append(h('p', { class: 'relay-state bad' }, err.message)); return; }
      if (current !== 'vagrant') return;
      body.textContent = '';
      if (!res.machines.length) {
        body.append(h('p', { class: 'muted' }, `No Vagrant machines found. Hostdeck reads Vagrant's machine list in ${res.home}; machines appear there after their first vagrant up.`));
      } else {
        body.append(
          h('p', { class: 'muted', style: { margin: '0 0 10px', fontSize: '13px' } },
            `Found ${res.machines.length} machine${res.machines.length === 1 ? '' : 's'}. They are added to the Vagrant group with the key Vagrant uses for them.`,
            res.cliMissing ? ' The vagrant command was not found, so addresses are the usual 127.0.0.1:2222; edit a server if its port differs.' : ''),
          h('div', { class: 'list-box' }, res.machines.map((v) => {
            const notes = [];
            if (v.box) notes.push(v.box);
            if (v.state) notes.push(v.state === 'running' ? 'running' : `${v.state.replace(/_/g, ' ')}: start it with vagrant up`);
            if (!v.exact && v.state === 'running') notes.push('port guessed');
            if (!v.keyPath) notes.push('no key found: add one after importing');
            return row({ ...v, alias: v.name, group: 'Vagrant', proxyJump: '' }, v.name, `${v.username}@${v.host}:${v.port}`, notes.join(' · '));
          })));
      }
    }
    loading = false;
    importBtn.disabled = !checks.length;
  }

  importBtn.addEventListener('click', async () => {
    if (loading) return;
    const picked = checks.filter((c) => c.box.checked).map((c) => c.item);
    if (!picked.length) { m.close(); return; }
    try {
      const n = await api.call('sshconfig:import', picked);
      m.close();
      await refreshServers();
      toast(`Imported ${n} server${n === 1 ? '' : 's'}.`);
      if (!state.selected && state.servers[0]) select(state.servers[0].id);
    } catch (err) { showError(err, 'Import failed'); }
  });

  m = openModal({
    title: 'Import servers',
    wide: true,
    body: h('div', null, tabs, body),
    foot: [h('button', { class: 'btn', onclick: () => m.close() }, 'Cancel'), importBtn],
  });
  load();
}

// ---------------------------------------------------------------------------
// Settings

async function openSettings() {
  const [settings, hosts, lockSt, logins] = await Promise.all([api.call('settings:get'), api.call('hosts:list'), api.call('lock:status'), api.call('logins:all')]);
  // App lock
  const autoLock = h('select', { id: 'auto-lock' }, [[5, 'After 5 minutes idle'], [15, 'After 15 minutes idle'], [30, 'After 30 minutes idle'], [60, 'After 1 hour idle'], [0, 'Only when I lock it']].map(([v, l]) => h('option', { value: String(v), selected: Number(settings.autoLockMinutes) === v }, l)));
  const lockSleep = h('input', { type: 'checkbox', id: 'lock-sleep', checked: Boolean(settings.lockOnSleep) });
  const lockBox = h('div');
  const drawLockBox = (enabled) => {
    lockBox.textContent = '';
    if (!enabled) {
      lockBox.append(
        h('p', { class: 'muted', style: { margin: '0 0 10px', fontSize: '13px' } }, `Ask for a PIN when Hostdeck opens, after it sits idle, and when you press ${MOD}+Shift+L.`),
        h('button', { class: 'btn small', onclick: async () => { if (await pinDialog('set')) drawLockBox(true); } }, 'Set a PIN…'));
      return;
    }
    lockBox.append(
      h('label', { class: 'field' }, h('span', null, 'Lock automatically'), autoLock, h('small', null, 'Idle means no typing or mouse use anywhere on this computer.')),
      h('label', { class: 'check', style: { marginBottom: '12px' } }, lockSleep, 'Also lock when the computer sleeps or its screen locks'),
      h('div', { class: 'inline', style: { flexWrap: 'wrap' } },
        h('button', { class: 'btn small', onclick: () => pinDialog('change') }, 'Change PIN…'),
        h('button', { class: 'btn small danger', onclick: async () => { if (await pinDialog('remove')) drawLockBox(false); } }, 'Remove PIN…'),
        h('button', { class: 'btn small', onclick: () => { m.close(); api.call('lock:now'); } }, `Lock now (${MOD}+Shift+L)`)));
  };
  drawLockBox(lockSt.enabled);

  // Saved browser passwords
  const loginBox = h('div', { class: 'list-box' });
  const drawLogins = (list) => {
    loginBox.textContent = '';
    if (!list.length) loginBox.append(h('div', { class: 'item muted' }, 'No saved passwords. When you sign in to a site in the Browser tab, Hostdeck offers to save it.'));
    for (const l of list) {
      loginBox.append(h('div', { class: 'item' },
        h('span', { class: 'grow' }, h('span', { class: 'mono' }, l.origin.replace(/^https?:\/\//, '')), h('span', { class: 'muted' }, `  ${l.username || '(no username)'} · via ${l.serverName || 'deleted server'}`)),
        h('button', { class: 'btn small', onclick: async () => { await api.call('logins:delete', l.serverId, l.origin, l.id); drawLogins(await api.call('logins:all')); } }, 'Delete')));
    }
  };
  drawLogins(logins);
  const info = state.info;
  const theme = h('select', null, [['system', 'Match system'], ['dark', 'Dark'], ['light', 'Light']].map(([v, l]) => h('option', { value: v, selected: settings.theme === v }, l)));
  const keep = h('input', { type: 'checkbox', checked: settings.keepOpenByDefault });
  const risky = h('input', { type: 'checkbox', checked: settings.confirmDangerous });
  const agent = h('input', { type: 'text', value: settings.agentPath || '', class: 'mono-input', placeholder: api.platform === 'win32' ? '\\\\.\\pipe\\openssh-ssh-agent or pageant' : '$SSH_AUTH_SOCK', spellcheck: false });

  const hostList = h('div', { class: 'list-box' });
  const drawHosts = (list) => {
    hostList.textContent = '';
    if (!list.length) hostList.append(h('div', { class: 'item muted' }, 'No trusted hosts yet.'));
    for (const k of list) {
      hostList.append(h('div', { class: 'item' },
        h('span', { class: 'grow' }, h('span', { class: 'mono' }, k.key), h('br'), h('span', { class: 'mono muted', style: { fontSize: '11.5px' } }, `${k.type}  ${k.fingerprint}`)),
        h('button', { class: 'btn small', onclick: async () => { await api.call('hosts:forget', k.key); drawHosts(await api.call('hosts:list')); } }, 'Forget')));
    }
  };
  drawHosts(hosts);

  const sec = info.security;
  const backendLabel = !sec.encrypted ? 'Not available' : sec.backend === 'os' ? (api.platform === 'darwin' ? 'macOS Keychain' : 'Windows DPAPI') : sec.weak ? 'Basic (no keyring found)' : `System keyring (${sec.backend})`;

  let m;
  m = openModal({
    title: 'Settings',
    wide: true,
    body: [
      h('div', { class: 'section-title' }, 'General'),
      h('label', { class: 'field' }, h('span', null, 'Theme'), theme),
      h('label', { class: 'check', style: { marginBottom: '10px' } }, keep, 'Keep connections open after running a command'),
      h('label', { class: 'check', style: { marginBottom: '14px' } }, risky, 'Ask before running commands that look destructive (rm -rf /, reboot, mkfs…)'),
      h('label', { class: 'field' }, h('span', null, 'SSH agent path'), agent, h('small', null, 'Leave empty to use the default agent.')),
      h('div', { class: 'section-title' }, 'Phone access'),
      h('p', { class: 'muted', style: { margin: '0 0 10px', fontSize: '13px' } }, 'Run commands, use a terminal and manage files on this computer from the Hostdeck Android app.'),
      h('button', { class: 'btn small', style: { marginBottom: '8px' }, onclick: () => { m.close(); openPhoneAccess(); } }, icon(PHONE_ICON), 'Phone access…'),
      h('div', { class: 'section-title' }, 'App lock'),
      lockBox,
      h('div', { class: 'section-title' }, 'Saved browser passwords'),
      loginBox,
      h('div', { class: 'section-title' }, 'Trusted host keys'),
      hostList,
      h('div', { class: 'section-title' }, 'Your data'),
      h('dl', { class: 'kv' },
        h('dt', null, 'Stored in'), h('dd', { class: 'mono', style: { fontSize: '12px' } }, sec.file),
        h('dt', null, 'Secret storage'), h('dd', null, backendLabel),
        h('dt', null, 'Version'), h('dd', null, `Hostdeck ${info.version}`)),
      h('div', { class: 'inline', style: { flexWrap: 'wrap' } },
        h('button', { class: 'btn small', onclick: () => api.call('app:showDataFolder') }, 'Show data folder'),
        h('button', { class: 'btn small', onclick: async () => { const p = await api.call('data:export'); if (p) toast(`Exported to ${p}. Passwords and keys are not included.`); } }, 'Export servers…'),
        h('button', { class: 'btn small', onclick: async () => { try { const r = await api.call('data:import'); if (r) { await refreshServers(); toast(`Imported ${r.added} server${r.added === 1 ? '' : 's'}.`); } } catch (e) { showError(e, 'Import failed'); } } }, 'Import servers…'),
        h('button', { class: 'btn small', onclick: () => api.call('app:openExternal', 'https://ramiatoui.com/hostdeck/docs/') }, 'Documentation')),
    ],
    foot: [
      h('button', { class: 'btn', onclick: () => m.close() }, 'Cancel'),
      h('button', { class: 'btn primary', onclick: async () => {
        state.settings = await api.call('settings:update', {
          theme: theme.value, keepOpenByDefault: keep.checked, confirmDangerous: risky.checked, agentPath: agent.value.trim(),
          autoLockMinutes: Number(autoLock.value), lockOnSleep: lockSleep.checked,
        });
        applyTheme();
        m.close();
      } }, 'Save settings'),
    ],
  });
}

// Set, change or remove the PIN. Resolves true when it worked.
function pinDialog(mode) {
  return new Promise((resolve) => {
    const field = (label, id) => {
      const input = h('input', { id, type: 'password', inputmode: 'numeric', autocomplete: 'off', maxlength: '12' });
      return [input, h('label', { class: 'field' }, h('span', null, label), input)];
    };
    const [current, currentField] = field('Current PIN', 'pin-current');
    const [next, nextField] = field('New PIN', 'pin-new');
    const [again, againField] = field('New PIN again', 'pin-again');
    const err = h('p', { class: 'muted', role: 'alert', style: { color: 'var(--danger)', margin: '0' } });
    let m;
    const submit = async () => {
      err.textContent = '';
      try {
        if (mode === 'remove') {
          await api.call('lock:disable', current.value);
          toast('PIN removed. Hostdeck no longer locks.');
        } else {
          if (!/^\d{4,12}$/.test(next.value)) throw new Error('The PIN must be 4 to 12 digits.');
          if (next.value !== again.value) throw new Error('The two new PINs are different.');
          await api.call('lock:set', next.value, mode === 'change' ? current.value : undefined);
          toast(mode === 'set' ? `PIN set. Press ${MOD}+Shift+L to lock Hostdeck.` : 'PIN changed.');
        }
        m.close();
        resolve(true);
      } catch (e) {
        err.textContent = e.message;
      }
    };
    const body = [
      mode === 'set' ? h('p', { class: 'muted', style: { marginTop: '0', fontSize: '13px' } }, 'Use 4 to 12 digits. It cannot be recovered: if you forget it, removing the lock also deletes saved passwords and keys.') : null,
      mode !== 'set' ? currentField : null,
      mode !== 'remove' ? nextField : null,
      mode !== 'remove' ? againField : null,
      err,
    ];
    m = openModal({
      title: { set: 'Set a PIN', change: 'Change PIN', remove: 'Remove PIN' }[mode],
      body,
      onCancel: () => resolve(false),
      foot: [
        h('button', { class: 'btn', onclick: () => { m.close(); resolve(false); } }, 'Cancel'),
        h('button', { class: `btn ${mode === 'remove' ? 'danger solid' : 'primary'}`, onclick: submit }, { set: 'Set PIN', change: 'Change PIN', remove: 'Remove PIN' }[mode]),
      ],
    });
    for (const input of [current, next, again]) input.addEventListener('keydown', (e) => { if (e.key === 'Enter') submit(); });
  });
}

// ---------------------------------------------------------------------------
// Phone access: let paired phones (the Hostdeck Android app) run commands,
// open a terminal and manage files on this computer.

const PHONE_ICON = '<rect x="7" y="2.5" width="10" height="19" rx="2.2"/><path d="M11 18.5h2"/>';

function agoText(ms) {
  if (!ms) return 'never';
  const s = Math.max(0, Math.round((Date.now() - ms) / 1000));
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86400)} days ago`;
}

const phone = { modal: null, redraw: null };

async function openPhoneAccess() {
  if (phone.modal) return;
  const body = h('div', { class: 'phone-access' });
  let st = await api.call('agent:status');
  let pairing = null; // { svg, expiresAt, fingerprint, addresses, port }
  let pairTimer = null;
  let busy = false;

  const set = async (patch) => {
    if (busy) return;
    busy = true;
    try {
      st = await api.call('agent:update', patch);
    } catch (e) {
      showError(e, 'Could not change phone access');
    } finally {
      busy = false;
      draw();
    }
  };

  const startPairing = async () => {
    try {
      pairing = await api.call('agent:pair');
      clearInterval(pairTimer);
      pairTimer = setInterval(() => {
        if (!pairing) return clearInterval(pairTimer);
        const left = pairing.expiresAt - Date.now();
        const el = body.querySelector('.pair-left');
        if (left <= 0) {
          pairing = null;
          clearInterval(pairTimer);
          draw();
        } else if (el) {
          el.textContent = `The code expires in ${Math.floor(left / 60000)}:${String(Math.floor((left % 60000) / 1000)).padStart(2, '0')}.`;
        }
        return null;
      }, 1000);
      draw();
    } catch (e) {
      showError(e, 'Could not start pairing');
    }
  };

  const stopPairing = async () => {
    pairing = null;
    clearInterval(pairTimer);
    st = await api.call('agent:cancelPair');
    draw();
  };

  const devicesBox = () => {
    const box = h('div', { class: 'list-box' });
    if (!st.devices.length) box.append(h('div', { class: 'item muted' }, 'No phones yet. Pair one to get started.'));
    for (const d of st.devices) {
      const seen = d.online ? 'Connected now' : `Last used ${agoText(d.lastSeenAt)}${d.lastAddress ? ` from ${d.lastAddress === 'tunnel' ? 'the tunnel' : d.lastAddress}` : ''}`;
      box.append(h('div', { class: 'item' },
        h('span', { class: `phone-dot${d.online ? ' on' : ''}`, 'aria-hidden': 'true' }),
        h('span', { class: 'grow' }, h('strong', null, d.name), h('br'), h('span', { class: 'muted', style: { fontSize: '12px' } }, seen)),
        h('button', { class: 'btn small danger', onclick: async () => {
          const ok = await confirmDialog({ title: `Remove “${d.name}”?`, desc: 'It can no longer use this computer. To use it again, pair it again.', confirm: 'Remove phone', danger: true });
          if (!ok) return;
          st = await api.call('agent:remove', d.id);
          draw();
        } }, 'Remove')));
    }
    return box;
  };

  const relayBox = () => {
    const candidates = state.servers.filter((s) => !s.jumpId);
    const select = h('select', { id: 'relay-server', onchange: async () => {
      busy = true;
      draw();
      try {
        st = await api.call('agent:relay', select.value || null);
      } catch (e) {
        st = await api.call('agent:status');
        showError(e, 'Could not open the tunnel');
      } finally {
        busy = false;
        draw();
      }
    } },
    h('option', { value: '' }, 'Off: only on the same network'),
    candidates.map((s) => h('option', { value: s.id, selected: st.relay && st.relay.serverId === s.id }, `${s.name}  (${s.username}@${s.host})`)));
    select.disabled = busy;
    let line = null;
    if (st.relay) {
      const r = st.relay;
      const name = (state.servers.find((s) => s.id === r.serverId) || {}).name || 'the server';
      if (busy || r.state === 'connecting') line = h('p', { class: 'relay-state' }, `Connecting to ${name}…`);
      else if (r.state === 'online') line = h('p', { class: 'relay-state ok' }, `Ready: your phone can reach this computer through ${name} (tunnel port ${r.port} on the server).`);
      else if (r.state === 'error') line = h('p', { class: 'relay-state bad' }, r.message || 'Not connected.');
    }
    return h('div', null,
      h('label', { class: 'field' }, h('span', null, 'Reach from anywhere through'), select,
        h('small', null, 'Hostdeck keeps a connection to this server open, and your phone connects through it. Your phone’s key is added to ~/.ssh/authorized_keys there, limited to this tunnel: it cannot open a shell on the server. Nothing is installed.')),
      line);
  };

  const pairPanel = () => h('div', { class: 'pair-panel' },
    h('div', { class: 'pair-qr', html: pairing.svg, role: 'img', 'aria-label': 'Pairing QR code' }),
    h('div', { class: 'pair-text' },
      h('h3', null, 'Scan with your phone'),
      h('ol', null,
        h('li', null, 'Open Hostdeck on your phone and tap ', h('strong', null, '+'), ', then ', h('strong', null, 'Pair with a computer'), '.'),
        h('li', null, 'Scan this code. Your phone needs to be on the same network as this computer for pairing.'),
        h('li', null, 'Allow the phone when this computer asks.')),
      h('p', { class: 'muted', style: { fontSize: '12px' } }, 'This computer’s key, shown on the phone too: ', h('span', { class: 'mono' }, pairing.fingerprint)),
      pairing.addresses.length ? null : h('p', { class: 'relay-state bad' }, 'This computer has no network address right now. Connect it to Wi-Fi or Ethernet.'),
      h('p', { class: 'pair-left muted', style: { fontSize: '12px' } }, ''),
      h('button', { class: 'btn small', onclick: stopPairing }, 'Cancel pairing')));

  function draw() {
    body.textContent = '';
    const enabled = h('input', { type: 'checkbox', id: 'agent-enabled', checked: st.enabled, disabled: busy, onchange: () => set({ enabled: enabled.checked }) });
    body.append(
      h('label', { class: 'check big' }, enabled, 'Let my phones use this computer'),
      h('p', { class: 'muted', style: { margin: '4px 0 16px', fontSize: '13px' } },
        'A paired phone can run commands, open a terminal and manage files here, with your user account’s rights. Only phones you pair and approve on this computer get in.'));
    if (!st.enabled) {
      body.append(h('p', { class: 'muted', style: { fontSize: '13px' } }, 'Get the Android app from the Hostdeck download page, then turn this on and pair your phone.'));
      return;
    }
    if (st.listenError) body.append(h('p', { class: 'relay-state bad' }, st.listenError));
    if (!st.terminal) body.append(h('p', { class: 'relay-state bad' }, 'Terminals from the phone work in a basic mode on this computer (no full-screen programs).'));

    body.append(h('div', { class: 'section-title' }, 'Phones'));
    if (pairing) body.append(pairPanel());
    else {
      body.append(devicesBox(), h('div', { class: 'inline', style: { margin: '10px 0 4px' } },
        h('button', { class: 'btn small primary', onclick: startPairing }, icon(PHONE_ICON), 'Pair a phone…')));
    }

    body.append(h('div', { class: 'section-title' }, 'From anywhere'), relayBox());

    const lan = h('input', { type: 'checkbox', checked: st.lan, disabled: busy, onchange: () => set({ lan: lan.checked }) });
    const port = h('input', { type: 'number', min: '1024', max: '65535', value: String(st.port), class: 'mono-input', style: { width: '110px' } });
    port.addEventListener('change', () => set({ port: Number(port.value) }));
    body.append(h('div', { class: 'section-title' }, 'On this network'),
      h('label', { class: 'check', style: { marginBottom: '8px' } }, lan, 'Allow phones on the same network to connect directly'),
      h('p', { class: 'muted', style: { margin: '0 0 10px 22px', fontSize: '12px' } },
        st.addresses.length ? `This computer: ${st.addresses.join(', ')}` : 'No network address right now.',
        ' · port ', port));

    const tray = h('input', { type: 'checkbox', checked: st.keepInTray, onchange: () => set({ keepInTray: tray.checked }) });
    const login = h('input', { type: 'checkbox', checked: st.openAtLogin, onchange: () => set({ openAtLogin: login.checked }) });
    body.append(h('div', { class: 'section-title' }, 'Keep it available'),
      h('label', { class: 'check', style: { marginBottom: '8px' } }, tray, 'Keep running in the tray when the window is closed'),
      h('label', { class: 'check', style: { marginBottom: '8px' } }, login, 'Open Hostdeck in the background when I sign in to this computer'),
      h('p', { class: 'muted', style: { margin: '0 0 6px', fontSize: '12px' } }, 'Your phone can only reach this computer while it is on and awake.'));

    if (st.platform === 'win32') {
      const sh = h('select', { onchange: () => set({ windowsShell: sh.value }) },
        h('option', { value: 'powershell', selected: st.windowsShell !== 'cmd' }, 'PowerShell'),
        h('option', { value: 'cmd', selected: st.windowsShell === 'cmd' }, 'Command Prompt (cmd)'));
      body.append(h('label', { class: 'field' }, h('span', null, 'Shell for commands from the phone'), sh));
    }
  }

  draw();
  phone.redraw = async () => {
    if (busy) return;
    st = await api.call('agent:status');
    if (pairing && !st.pairing) {
      pairing = null;
      clearInterval(pairTimer);
    }
    draw();
  };
  const done = () => {
    clearInterval(pairTimer);
    if (pairing) api.call('agent:cancelPair');
    phone.modal = null;
    phone.redraw = null;
  };
  phone.modal = openModal({
    title: 'Phone access',
    wide: true,
    body,
    onCancel: done,
    foot: [h('button', { class: 'btn primary', onclick: () => { phone.modal.close(); done(); } }, 'Done')],
  });
}

api.on('agent:status', () => {
  if (phone.redraw) phone.redraw();
  updatePhoneButton();
});
api.on('agent:device', (e) => {
  if (e.event === 'connected') toast(`${e.name} is connected to this computer.`);
  else if (e.event === 'paired') toast(`${e.name} is paired. It can now use this computer.`);
});

async function updatePhoneButton() {
  const btn = document.getElementById('open-phone');
  if (!btn || state.locked) return;
  try {
    const st = await api.call('agent:status');
    const online = st.devices.filter((d) => d.online).length;
    btn.classList.toggle('on', st.enabled);
    btn.title = !st.enabled ? 'Phone access (off)' : online ? `Phone access: ${online} connected` : 'Phone access (on)';
  } catch (_) { /* locked or starting */ }
}


// ---------------------------------------------------------------------------
// global wiring

document.getElementById('add-server').addEventListener('click', () => editServer());
document.getElementById('open-import').addEventListener('click', () => importServers('ssh'));
document.getElementById('open-settings').addEventListener('click', openSettings);
document.getElementById('lock-app').addEventListener('click', lockFromUi);
document.getElementById('open-phone').addEventListener('click', () => openPhoneAccess());
document.getElementById('search').addEventListener('input', (e) => { state.query = e.target.value; renderDeck(); });


// ---------------------------------------------------------------------------
// App lock: optional PIN. The main process refuses requests while locked, so
// this screen is the only thing that works until the PIN is entered.

const LOCK_ICON = '<rect x="5" y="11" width="14" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/>';
const LOCK_LAYERS = ['app', 'modal-root', 'browser-layer', 'toasts'];

function showLock() {
  state.locked = true;
  closeMenu();
  for (const id of LOCK_LAYERS) {
    const el = document.getElementById(id);
    if (el) el.inert = true;
  }
  document.body.classList.add('locked');
  if (document.activeElement && document.activeElement.blur) document.activeElement.blur();
  let el = document.getElementById('lock');
  if (el) el.remove();
  el = h('div', { id: 'lock', class: 'lock', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Hostdeck is locked' });
  document.body.append(el);
  drawUnlock(el);
}

function drawUnlock(el) {
  el.textContent = '';
  const input = h('input', { id: 'lock-pin', type: 'password', inputmode: 'numeric', autocomplete: 'off', maxlength: '12', 'aria-label': 'PIN', placeholder: 'PIN' });
  const msg = h('p', { class: 'lock-msg', role: 'alert' });
  const button = h('button', { class: 'btn primary', type: 'submit' }, 'Unlock');
  let timer = null;
  const wait = (seconds) => {
    clearInterval(timer);
    input.disabled = true;
    button.disabled = true;
    let left = seconds;
    const tick = () => {
      if (left <= 0) {
        clearInterval(timer);
        input.disabled = false;
        button.disabled = false;
        msg.textContent = '';
        input.focus();
        return;
      }
      msg.textContent = `Too many wrong PINs. Try again in ${left} s.`;
      left -= 1;
    };
    tick();
    timer = setInterval(tick, 1000);
  };
  const form = h('form', {
    class: 'lock-form',
    onsubmit: async (e) => {
      e.preventDefault();
      if (!input.value) { input.focus(); return; }
      const res = await api.call('lock:unlock', input.value);
      input.value = '';
      if (res.ok) { hideLock(); return; }
      if (res.waitSeconds) wait(res.waitSeconds);
      else msg.textContent = res.attemptsLeft ? `Wrong PIN. ${res.attemptsLeft} ${res.attemptsLeft === 1 ? 'try' : 'tries'} left before a short wait.` : 'Wrong PIN.';
      input.focus();
    },
  }, input, button);
  el.append(h('div', { class: 'lock-card' },
    h('div', { class: 'lock-mark' }, icon(LOCK_ICON)),
    h('h1', null, 'Hostdeck is locked'),
    h('p', { class: 'muted' }, 'Enter your PIN to continue. Connections and terminals keep running in the background.'),
    form, msg,
    h('button', { class: 'text-btn', type: 'button', onclick: () => drawForgot(el) }, 'Forgot your PIN?')));
  api.call('lock:status').then((st) => { if (st.waitSeconds) wait(st.waitSeconds); });
  setTimeout(() => input.focus(), 0);
}

function drawForgot(el) {
  el.textContent = '';
  el.append(h('div', { class: 'lock-card' },
    h('div', { class: 'lock-mark warn' }, icon(LOCK_ICON)),
    h('h1', null, 'Remove the lock?'),
    h('p', null, 'The PIN cannot be recovered. You can remove the lock, but to keep your servers safe Hostdeck also deletes everything secret it stored:'),
    h('ul', { class: 'lock-list' },
      h('li', null, 'saved server passwords, pasted private keys and passphrases'),
      h('li', null, 'saved browser passwords, cookies and sign-ins'),
      h('li', null, 'command history'),
      h('li', null, 'paired phones (pair them again afterwards)')),
    h('p', { class: 'muted' }, 'Your server list, snippets and settings stay. Key files on your computer are not touched. Open connections are closed.'),
    h('div', { class: 'lock-actions' },
      h('button', { class: 'btn', type: 'button', onclick: () => drawUnlock(el) }, 'Cancel'),
      h('button', { class: 'btn danger solid', type: 'button', onclick: async () => {
        await api.call('lock:reset');
        for (const v of Object.values(state.views)) {
          if (v.browser && v.browser.wrap) v.browser.wrap.remove();
          v.browser = null;
          v.history = [];
        }
        hideLock();
        toast('The lock and all saved secrets were removed. Set a new PIN in Settings if you want one.');
      } }, 'Delete secrets and remove lock'))));
}

function hideLock() {
  if (!state.locked) return;
  state.locked = false;
  const el = document.getElementById('lock');
  if (el) el.remove();
  for (const id of LOCK_LAYERS) {
    const node = document.getElementById(id);
    if (node) node.inert = false;
  }
  document.body.classList.remove('locked');
  if (!state.started) init().catch((err) => showError(err, 'Hostdeck failed to start'));
  else { refreshServers().then(() => renderMain()); }
}

async function lockFromUi() {
  const st = await api.call('lock:status');
  if (st.enabled) await api.call('lock:now');
  else { await openSettings(); toast('Set a PIN to lock Hostdeck.'); }
}

api.on('lock', ({ locked }) => (locked ? showLock() : hideLock()));

api.on('menu', (action) => {
  if (state.locked) return;
  if (action === 'lock-setup') { modalStack.forEach((m) => m.close()); lockFromUi(); return; }
  if (modalStack.length) return;
  if (action === 'add-server') editServer();
  else if (action === 'import-ssh-config') importServers('ssh');
  else if (action === 'import-vagrant') importServers('vagrant');
  else if (action === 'settings') openSettings();
});

document.addEventListener('keydown', (e) => {
  if (state.locked) return;
  const mod = isMac ? e.metaKey : e.ctrlKey;
  if (mod && e.shiftKey && (e.key === 'L' || e.key === 'l')) { e.preventDefault(); lockFromUi(); return; }
  if (!mod || modalStack.length) return;
  if (e.key === 'k') { e.preventDefault(); document.getElementById('search').focus(); }
  if (e.shiftKey && (e.key === 'F' || e.key === 'f') && state.selected && view(state.selected).tab === 'browser') { e.preventDefault(); toggleFocusMode(); return; }
  if (e.key === 'f' && state.selected && view(state.selected).tab === 'files' && !view(state.selected).editor) {
    const box = document.getElementById('file-search');
    if (box) { e.preventDefault(); box.focus(); box.select(); }
  }
  if (state.selected && ['1', '2', '3', '4', '5'].includes(e.key) && !e.shiftKey) {
    e.preventDefault();
    setTab(['run', 'terminal', 'files', 'browser', 'docker'][Number(e.key) - 1]);
  }
});

window.addEventListener('beforeunload', (e) => {
  if (Object.values(state.views).some((v) => v.editor && v.editor.dirty)) e.returnValue = false;
});

start().catch((err) => showError(err, 'Hostdeck failed to start'));
