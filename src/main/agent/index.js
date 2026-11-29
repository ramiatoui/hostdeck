// Phone access: a small SSH server inside Hostdeck so a paired phone can run
// commands, open a terminal and manage files on this computer.
//
// Security model
//  - Off until the user turns it on. Only paired phones can sign in, with an
//    Ed25519 key that never leaves the phone. Passwords are never accepted.
//  - Pairing: the computer shows a QR code with a one-time code (valid five
//    minutes) and its own host key fingerprint, so the phone can verify it is
//    talking to this computer. The phone signs in with the code and its key,
//    and the user must approve the phone on the computer.
//  - Copying servers (with saved passwords and keys) to the phone needs a
//    second approval on the computer, every time.
//  - Everything runs as the user who runs Hostdeck, never with more rights.
const { EventEmitter } = require('events');
const crypto = require('crypto');
const fs = require('fs');
const net = require('net');
const os = require('os');
const { Server, utils } = require('ssh2');
const { serveSftp } = require('./sftp-server');
const { attach, hasPty, shellFor } = require('./process');
const { Relay } = require('./relay');
const { HEALTH_COMMAND, parseHealth } = require('../health');
const { expandHome } = require('../sshconfig');

const DEFAULT_PORT = 47022;
const PAIRING_TTL_MS = 5 * 60 * 1000;
const APPROVAL_TIMEOUT_MS = 2 * 60 * 1000;
const MAX_FAILURES = 10;
const FAILURE_WINDOW_MS = 60 * 1000;

/** Resolve `promise`, or `fallback` after `ms` (the timer is always cleared). */
function within(promise, ms, fallback) {
  let timer;
  return Promise.race([
    Promise.resolve(promise),
    new Promise((resolve) => { timer = setTimeout(() => resolve(fallback), ms); }),
  ]).finally(() => clearTimeout(timer));
}

function fingerprint(blob) {
  return `SHA256:${crypto.createHash('sha256').update(blob).digest('base64').replace(/=+$/, '')}`;
}

function lanAddresses() {
  const out = [];
  for (const [name, list] of Object.entries(os.networkInterfaces())) {
    for (const a of list || []) {
      if (a.internal || a.family !== 'IPv4' && a.family !== 4) continue;
      if (/^(docker|br-|veth|virbr|vmnet|vboxnet)/.test(name)) continue;
      out.push(a.address);
    }
  }
  return [...new Set(out)];
}

function b64url(buf) {
  return Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function runCapture(command) {
  const { execFile } = require('child_process');
  const shell = shellFor();
  return new Promise((resolve) => {
    execFile(shell.file, shell.command(command), { timeout: 10000, windowsHide: true, maxBuffer: 1024 * 1024 }, (err, stdout) => resolve(String(stdout || '')));
  });
}

/** Health of this computer, in the same shape as a server's. */
async function localHealth() {
  if (process.platform === 'linux') {
    const h = parseHealth(await runCapture(HEALTH_COMMAND));
    if (h.memory) return h;
  }
  const total = os.totalmem();
  const free = os.freemem();
  const used = Math.max(0, total - free);
  const health = {
    uptimeSec: Math.floor(os.uptime()),
    load: process.platform === 'win32' ? null : os.loadavg().map((n) => Math.round(n * 100) / 100),
    cpus: os.cpus().length || null,
    memory: { total, used, available: free, percent: Math.round((used / total) * 100) },
    swap: null,
    disk: null,
  };
  try {
    const mount = process.platform === 'win32' ? `${os.homedir().slice(0, 2)}\\` : '/';
    const st = fs.statfsSync(mount);
    const t = st.blocks * st.bsize;
    const avail = st.bavail * st.bsize;
    const u = t - st.bfree * st.bsize;
    health.disk = { mount, total: t, used: u, available: avail, percent: Math.ceil((u / (u + avail || 1)) * 100) };
  } catch (_) { /* ignore */ }
  return health;
}

class PhoneAgent extends EventEmitter {
  /**
   * @param {object} opts
   * @param {import('../store').Store} opts.store
   * @param {import('../ssh').SshManager} opts.ssh
   * @param {(kind: 'pair'|'servers', info: object) => Promise<boolean>} opts.approve asks the user on this computer
   * @param {() => boolean} [opts.isLocked]
   * @param {string} [opts.appVersion]
   */
  constructor({ store, ssh, approve, isLocked = () => false, appVersion = '' }) {
    super();
    this.store = store;
    this.ssh = ssh;
    this.approve = approve;
    this.isLocked = isLocked;
    this.appVersion = appVersion;
    this.server = null;
    this.listening = null; // { host, port }
    this.listenError = '';
    this.pairing = null; // { token, expiresAt }
    this.clients = new Set(); // { client, device, address }
    this.failures = new Map(); // address -> [timestamps]
    this.relay = new Relay({ ssh, onConnection: (stream) => this._inject(stream) });
    this.relay.on('status', () => this.emit('status', this.status()));
  }

  // ---- configuration -----------------------------------------------------

  get cfg() {
    if (!this.store.data.agent) this.store.data.agent = {};
    const a = this.store.data.agent;
    if (!a.id) a.id = crypto.randomBytes(8).toString('hex');
    if (a.enabled === undefined) a.enabled = false;
    if (a.lan === undefined) a.lan = true;
    if (!a.port) a.port = DEFAULT_PORT;
    if (!Array.isArray(a.devices)) a.devices = [];
    if (a.relay === undefined) a.relay = null;
    if (!a.windowsShell) a.windowsShell = 'powershell';
    return a;
  }

  async _hostKey() {
    const a = this.cfg;
    if (a.hostKey && a.hostKey.sealed) return this.store._open(a.hostKey.sealed);
    if (a.hostKey && a.hostKey.plain) return a.hostKey.plain;
    let keys;
    for (;;) {
      keys = utils.generateKeyPairSync('ed25519');
      if (!(utils.parseKey(keys.private) instanceof Error)) break;
    }
    a.hostKey = this.store.cipher.available() ? { sealed: await this.store._seal(keys.private) } : { plain: keys.private };
    this.store.save();
    return keys.private;
  }

  async hostKeyFingerprint() {
    const key = utils.parseKey(await this._hostKey());
    return fingerprint(key.getPublicSSH());
  }

  status() {
    const a = this.cfg;
    return {
      enabled: a.enabled,
      lan: a.lan,
      port: a.port,
      listening: this.listening,
      listenError: this.listenError,
      addresses: lanAddresses(),
      relay: a.relay ? { ...this.relay.status(), serverId: a.relay.serverId, port: this.relay.port || a.relay.port } : null,
      devices: a.devices.map((d) => ({
        id: d.id,
        name: d.name,
        fingerprint: d.fingerprint,
        addedAt: d.addedAt,
        lastSeenAt: d.lastSeenAt || null,
        lastAddress: d.lastAddress || '',
        online: [...this.clients].some((c) => c.device && c.device.id === d.id),
      })),
      pairing: this.pairing && this.pairing.expiresAt > Date.now() ? { expiresAt: this.pairing.expiresAt } : null,
      terminal: hasPty(),
      windowsShell: a.windowsShell,
      platform: process.platform,
    };
  }

  // ---- lifecycle ---------------------------------------------------------

  async start() {
    const a = this.cfg;
    if (!a.enabled) return this.status();
    if (!this.server) {
      const hostKey = await this._hostKey();
      this.server = new Server({ hostKeys: [hostKey], ident: `Hostdeck_${this.appVersion || '0'}` }, (client, info) => this._onClient(client, info));
      // Keep the raw sockets so turning phone access off cuts every
      // connection at once, even ones still signing in.
      this.sockets = new Set();
      this.server._srv.on('connection', (sock) => {
        this.sockets.add(sock);
        sock.once('close', () => this.sockets.delete(sock));
        if (sock.setNoDelay) sock.setNoDelay(true); // no 40 ms Nagle stalls on file transfers
      });
      this.server.on('error', (err) => {
        this.listenError = err.code === 'EADDRINUSE' ? `Port ${a.port} is already in use. Choose another port.` : err.message;
        this.listening = null;
        this.emit('status', this.status());
      });
    }
    await this._listen();
    if (a.relay && a.relay.serverId && this.relay.serverId !== a.relay.serverId) this._startRelay(false).catch(() => null);
    this.emit('status', this.status());
    return this.status();
  }

  /** Listen on the network when allowed (or while pairing), otherwise not at all. */
  async _listen() {
    const a = this.cfg;
    const wantLan = a.enabled && (a.lan || (this.pairing && this.pairing.expiresAt > Date.now()));
    const host = '0.0.0.0';
    const want = wantLan ? { host, port: a.port } : null;
    const same = (x, y) => (x && y ? x.host === y.host && x.port === y.port : x === y);
    if (same(this.listening, want)) return;
    if (this.listening) {
      await new Promise((resolve) => this.server._srv.close(() => resolve()));
      this.listening = null;
    }
    this.listenError = '';
    if (!want) return;
    await new Promise((resolve) => {
      const srv = this.server._srv;
      const onError = (err) => {
        srv.off('listening', onListening);
        this.listenError = err.code === 'EADDRINUSE' ? `Port ${want.port} is already in use. Choose another port.` : err.message;
        resolve();
      };
      const onListening = () => {
        srv.off('error', onError);
        this.listening = { host: want.host, port: srv.address().port };
        resolve();
      };
      srv.once('error', onError);
      srv.once('listening', onListening);
      srv.listen(want.port, want.host);
    });
  }

  async stop() {
    this.relay.stop();
    for (const c of this.clients) {
      try { c.client.end(); } catch (_) { /* ignore */ }
    }
    this.clients.clear();
    for (const sock of this.sockets || []) sock.destroy();
    if (this.server) {
      if (this.listening) await new Promise((resolve) => this.server._srv.close(() => resolve()));
      this.server = null;
    }
    this.listening = null;
    this.pairing = null;
    clearTimeout(this.pairingTimer);
    this.emit('status', this.status());
  }

  async update(patch = {}) {
    const a = this.cfg;
    if (patch.port !== undefined) {
      const n = parseInt(patch.port, 10);
      if (!(n >= 1024 && n <= 65535)) throw new Error('Choose a port between 1024 and 65535.');
      if (n !== a.port && this.listening) {
        await new Promise((resolve) => this.server._srv.close(() => resolve()));
        this.listening = null;
      }
      a.port = n;
    }
    if (patch.lan !== undefined) a.lan = Boolean(patch.lan);
    if (patch.windowsShell !== undefined) a.windowsShell = patch.windowsShell === 'cmd' ? 'cmd' : 'powershell';
    if (patch.enabled !== undefined) a.enabled = Boolean(patch.enabled);
    this.store.save();
    if (a.enabled) await this.start();
    else await this.stop();
    return this.status();
  }

  // ---- relay ("reach from anywhere") -----------------------------------------

  async setRelay(serverId) {
    const a = this.cfg;
    if (!serverId) {
      a.relay = null;
      this.store.save();
      this.relay.stop();
      this.emit('status', this.status());
      return this.status();
    }
    const server = this.store.getServer(serverId);
    if (!server) throw new Error('Server not found');
    if (server.jumpId) throw new Error('Choose a server you reach directly, without a jump host: your phone has to reach it on its own.');
    const port = a.relay && a.relay.serverId === serverId ? a.relay.port : null;
    a.relay = { serverId, port };
    this.store.save();
    if (a.enabled) await this._startRelay(true);
    this.emit('status', this.status());
    return this.status();
  }

  async _startRelay(interactive) {
    const a = this.cfg;
    if (!a.relay) return null;
    const res = await this.relay.start(a.relay.serverId, a.relay.port, {
      interactive,
      agentId: a.id,
      getDevices: () => this.cfg.devices,
      onPortChange: (port) => {
        if (this.cfg.relay) {
          this.cfg.relay.port = port;
          this.store.save();
        }
      },
    });
    if (this.cfg.relay && this.relay.port && this.cfg.relay.port !== this.relay.port) {
      this.cfg.relay.port = this.relay.port;
      this.store.save();
    }
    return res;
  }

  _relayInfo() {
    const a = this.cfg;
    if (!a.relay) return null;
    const s = this.store.getServer(a.relay.serverId);
    if (!s) return null;
    const known = this.store.getKnownHost(s.host, s.port);
    return {
      host: s.host,
      port: s.port,
      username: s.username,
      hostKey: known ? known.fingerprint : null,
      tunnelPort: this.relay.port || a.relay.port,
      online: this.relay.state === 'online',
    };
  }

  _inject(stream) {
    if (!this.server) {
      stream.destroy();
      return;
    }
    stream.remoteAddress = 'tunnel';
    this.sockets.add(stream);
    stream.once('close', () => this.sockets.delete(stream));
    this.server.injectSocket(stream);
  }

  // ---- pairing -----------------------------------------------------------

  async startPairing() {
    const a = this.cfg;
    if (!a.enabled) throw new Error('Turn on phone access first.');
    const token = b64url(crypto.randomBytes(18));
    this.pairing = { token, expiresAt: Date.now() + PAIRING_TTL_MS };
    await this.start();
    await this._listen();
    clearTimeout(this.pairingTimer);
    this.pairingTimer = setTimeout(() => this.cancelPairing(), PAIRING_TTL_MS + 1000);
    if (this.pairingTimer.unref) this.pairingTimer.unref();
    const payload = {
      v: 1,
      id: a.id,
      n: os.hostname(),
      os: process.platform,
      a: lanAddresses(),
      p: this.listening ? this.listening.port : a.port,
      k: await this.hostKeyFingerprint(),
      t: token,
    };
    this.emit('status', this.status());
    return { link: `hostdeck://pair?d=${b64url(JSON.stringify(payload))}`, expiresAt: this.pairing.expiresAt, payload };
  }

  cancelPairing() {
    clearTimeout(this.pairingTimer);
    this.pairing = null;
    this._listen().catch(() => null).then(() => this.emit('status', this.status()));
  }

  async removeDevice(id) {
    const a = this.cfg;
    a.devices = a.devices.filter((d) => d.id !== id);
    this.store.save();
    for (const c of [...this.clients]) {
      if (c.device && c.device.id === id) {
        try { c.client.end(); } catch (_) { /* ignore */ }
      }
    }
    try {
      await this.relay.syncKeys();
    } catch (_) { /* updated on the next connection */ }
    this.emit('status', this.status());
    return this.status();
  }

  /** Forgotten PIN: unpair every phone. */
  forgetDevices() {
    const a = this.cfg;
    a.devices = [];
    this.store.save();
    for (const c of this.clients) {
      try { c.client.end(); } catch (_) { /* ignore */ }
    }
    this.relay.syncKeys().catch(() => null);
  }

  // ---- connections -------------------------------------------------------

  _blocked(address) {
    const now = Date.now();
    const list = (this.failures.get(address) || []).filter((t) => now - t < FAILURE_WINDOW_MS);
    this.failures.set(address, list);
    return list.length >= MAX_FAILURES;
  }

  _failed(address) {
    const list = this.failures.get(address) || [];
    list.push(Date.now());
    this.failures.set(address, list);
  }

  _onClient(client, info) {
    const address = (info && info.ip) || 'tunnel';
    const entry = { client, device: null, address };
    if (this._blocked(address)) {
      client.end();
      return;
    }
    this.clients.add(entry);
    client.on('error', () => { /* closed below */ });
    client.on('close', () => {
      this.clients.delete(entry);
      if (entry.device) this.emit('device', { event: 'disconnected', name: entry.device.name });
      this.emit('status', this.status());
    });
    client.on('authentication', (ctx) => this._auth(ctx, entry).catch(() => ctx.reject()));
    client.on('ready', () => {
      const d = this.cfg.devices.find((x) => x.id === entry.device.id);
      if (d) {
        d.lastSeenAt = Date.now();
        d.lastAddress = address;
        this.store.save();
      }
      this.emit('device', { event: 'connected', name: entry.device.name, address });
      this.emit('status', this.status());
      client.on('session', (accept) => this._session(accept(), entry));
      client.on('tcpip', (accept, reject, info) => this._forward(accept, reject, info));
      client.on('request', (accept, reject) => reject && reject());
    });
  }

  async _auth(ctx, entry) {
    if (ctx.method !== 'publickey' || !ctx.key) {
      if (ctx.method !== 'none') this._failed(entry.address);
      return ctx.reject(['publickey']);
    }
    const keyText = `${ctx.key.algo} ${ctx.key.data.toString('base64')}`;
    const parsed = utils.parseKey(keyText);
    if (parsed instanceof Error) return ctx.reject(['publickey']);
    const verified = () => parsed.verify(ctx.blob, ctx.signature, ctx.hashAlgo) === true;

    const m = /^pair:([A-Za-z0-9_-]+):?(.*)$/.exec(ctx.username || '');
    if (m) {
      const p = this.pairing;
      const valid = p && p.expiresAt > Date.now() && m[1].length === p.token.length
        && crypto.timingSafeEqual(Buffer.from(m[1]), Buffer.from(p.token));
      if (!valid) {
        this._failed(entry.address);
        return ctx.reject(['publickey']);
      }
      if (!ctx.signature) return ctx.accept(); // key is acceptable, phone signs next
      if (!verified()) return ctx.reject(['publickey']);
      this.pairing = null; // one use only
      clearTimeout(this.pairingTimer);
      let name = 'Phone';
      try { name = decodeURIComponent(m[2] || '').trim().slice(0, 60) || 'Phone'; } catch (_) { /* keep default */ }
      const fp = fingerprint(ctx.key.data);
      if (this.isLocked()) return ctx.reject();
      const allowed = await within(this.approve('pair', { name, fingerprint: fp, address: entry.address }), APPROVAL_TIMEOUT_MS, false);
      this._listen().catch(() => null);
      if (!allowed) return ctx.reject();
      const device = { id: crypto.randomBytes(6).toString('hex'), name, publicKey: keyText, fingerprint: fp, addedAt: Date.now() };
      this.cfg.devices.push(device);
      this.store.save();
      entry.device = device;
      ctx.accept();
      this.emit('device', { event: 'paired', name });
      this.relay.syncKeys().catch(() => null);
      return null;
    }

    const blob = ctx.key.data.toString('base64');
    const device = this.cfg.devices.find((d) => d.publicKey.split(' ')[1] === blob);
    if (!device) {
      if (ctx.signature) this._failed(entry.address);
      return ctx.reject(['publickey']);
    }
    if (!ctx.signature) return ctx.accept();
    if (!verified()) {
      this._failed(entry.address);
      return ctx.reject(['publickey']);
    }
    entry.device = device;
    return ctx.accept();
  }

  /**
   * A paired phone opens a connection from this computer (like `ssh -J`):
   * how the phone reaches Vagrant machines and other hosts only this
   * computer can reach. The phone can already run any command here, so this
   * gives it nothing new.
   */
  _forward(accept, reject, info) {
    const sock = net.connect({ host: info.destIP, port: info.destPort });
    let open = false;
    sock.setTimeout(15000, () => { if (!open) sock.destroy(new Error('timeout')); });
    sock.once('error', () => { if (!open) reject(); });
    sock.once('connect', () => {
      open = true;
      sock.setTimeout(0);
      sock.setNoDelay(true);
      const channel = accept();
      if (!channel) {
        sock.destroy();
        return;
      }
      channel.pipe(sock).pipe(channel);
      channel.on('close', () => sock.destroy());
      sock.on('close', () => channel.destroy());
      sock.on('error', () => channel.destroy());
    });
  }

  _session(session, entry) {
    let ptyInfo = null;
    let proc = null;
    session.on('pty', (accept, reject, info) => {
      ptyInfo = info;
      if (accept) accept();
    });
    session.on('window-change', (accept, reject, info) => {
      if (proc) proc.resize(info.cols, info.rows);
      if (accept) accept();
    });
    session.on('env', (accept) => accept && accept());
    session.on('signal', (accept, reject, info) => {
      if (proc) proc.signal(info.name);
      if (accept) accept();
    });
    session.on('auth-agent', (accept, reject) => reject && reject());
    session.on('x11', (accept, reject) => reject && reject());
    session.on('exec', (accept, reject, info) => {
      const stream = accept();
      const builtin = /^hostdeck:([a-z]+)(?:\s+(.*))?$/s.exec(String(info.command || '').trim());
      if (builtin) {
        this._builtin(stream, builtin[1], builtin[2] || '', entry);
        return;
      }
      proc = attach(stream, { command: info.command, pty: ptyInfo, windowsShell: this.cfg.windowsShell });
    });
    session.on('shell', (accept) => {
      const stream = accept();
      proc = attach(stream, { command: null, pty: ptyInfo || { cols: 80, rows: 24, term: 'xterm-256color' }, windowsShell: this.cfg.windowsShell });
    });
    session.on('sftp', (accept) => serveSftp(accept()));
    session.on('subsystem', (accept, reject) => reject && reject());
  }

  async _builtin(stream, name, arg, entry) {
    const reply = (obj) => {
      stream.write(`${JSON.stringify(obj)}\n`);
      stream.exit(0);
      stream.end();
    };
    const fail = (message, code = 1) => {
      stream.stderr.write(`${message}\n`);
      stream.exit(code);
      stream.end();
    };
    try {
      if (name === 'info') return reply(await this._info(entry));
      if (name === 'health') return reply(await localHealth());
      if (name === 'servers') {
        if (this.isLocked()) return fail('Hostdeck is locked on your computer. Unlock it, then try again.', 3);
        const count = this.store.data.servers.length;
        const allowed = await within(this.approve('servers', { name: entry.device.name, count }), APPROVAL_TIMEOUT_MS, false);
        if (!allowed) return fail('Not allowed on your computer.', 2);
        return reply(await this._serversForPhone());
      }
      return fail(`Unknown Hostdeck command: ${name}`, 127);
    } catch (err) {
      return fail(err.message);
    }
  }

  async _info(entry) {
    let user = '';
    try { user = os.userInfo().username; } catch (_) { /* ignore */ }
    return {
      v: 1,
      id: this.cfg.id,
      name: os.hostname(),
      user,
      os: process.platform,
      arch: process.arch,
      home: os.homedir(),
      shell: shellFor({ windowsShell: this.cfg.windowsShell }).name,
      terminal: hasPty(),
      version: this.appVersion,
      deviceId: entry.device ? entry.device.id : null,
      lan: { addresses: lanAddresses(), port: this.listening ? this.listening.port : this.cfg.port, enabled: this.cfg.lan },
      relay: this._relayInfo(),
    };
  }

  /** The server list with secrets (and key file contents) for a paired phone. */
  async _serversForPhone() {
    const servers = [];
    for (const s of this.store.data.servers) {
      const full = await this.store.getServerWithSecrets(s.id);
      if (full.auth === 'key' && !full.keyText && full.keyPath) {
        try { full.keyText = fs.readFileSync(expandHome(full.keyPath), 'utf8'); } catch (_) { /* phone asks later */ }
      }
      const known = this.store.getKnownHost(full.host, full.port);
      servers.push({
        id: full.id,
        name: full.name,
        group: full.group,
        host: full.host,
        port: full.port,
        username: full.username,
        auth: full.auth,
        password: full.askPassword ? '' : full.password || '',
        askPassword: Boolean(full.askPassword),
        keyText: full.keyText || '',
        passphrase: full.passphrase || '',
        jumpId: full.jumpId || '',
        keepAlive: full.keepAlive,
        startDir: full.startDir || '',
        color: full.color || '',
        notes: full.notes || '',
        legacyAlgorithms: Boolean(full.legacyAlgorithms),
        hostKey: known ? { type: known.type, fingerprint: known.fingerprint } : null,
      });
    }
    return { v: 1, servers, snippets: this.store.listSnippets() };
  }
}

module.exports = { PhoneAgent, lanAddresses, localHealth, fingerprint, DEFAULT_PORT };
