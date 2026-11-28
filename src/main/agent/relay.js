// "Reach from anywhere": the computer keeps an SSH connection to one of the
// user's own servers and asks it to forward 127.0.0.1:<port> on the server
// back to this computer (like `ssh -R`). A paired phone connects to that
// server and opens 127.0.0.1:<port> there, which arrives here.
//
// The phone gets into the server with its own key, which Hostdeck adds to
// ~/.ssh/authorized_keys on the server with restrictions: no shell, no
// commands, and port forwarding only to 127.0.0.1:<port>. Nothing else
// changes on the server and nothing is installed there.
const { EventEmitter } = require('events');
const crypto = require('crypto');
const path = require('path');

const posix = path.posix;
const MARK = 'hostdeck-phone';
const MIN_PORT = 20000;
const MAX_PORT = 60999;

function randomPort() {
  return MIN_PORT + crypto.randomInt(MAX_PORT - MIN_PORT + 1);
}

/** The authorized_keys line that lets one phone open only the tunnel port. */
function keyLine(device, port, agentId) {
  const opts = [
    'restrict',
    'port-forwarding',
    `permitopen="127.0.0.1:${port}"`,
    'command="echo This key only opens the Hostdeck tunnel."',
  ].join(',');
  return `${opts} ${device.publicKey} ${MARK}:${agentId}:${device.id}`;
}

/**
 * Replace this computer's phone lines in an authorized_keys file, keeping
 * every other line exactly as it was.
 */
function updateAuthorizedKeys(text, { devices, port, agentId }) {
  const marker = ` ${MARK}:${agentId}:`;
  const lines = String(text || '').split('\n');
  if (lines.length && lines[lines.length - 1] === '') lines.pop();
  const kept = lines.filter((l) => !l.includes(marker));
  for (const d of devices) kept.push(keyLine(d, port, agentId));
  return kept.length ? `${kept.join('\n')}\n` : '';
}

function sftpOps(sftp) {
  const p = (fn) => (...args) => new Promise((resolve, reject) => fn.call(sftp, ...args, (err, v) => (err ? reject(err) : resolve(v))));
  return {
    realpath: p(sftp.realpath),
    stat: p(sftp.stat),
    mkdir: p(sftp.mkdir),
    readFile: p(sftp.readFile),
    writeFile: p(sftp.writeFile),
    chmod: p(sftp.chmod),
    unlink: p(sftp.unlink),
    posixRename: (a, b) => new Promise((resolve, reject) => {
      try {
        sftp.ext_openssh_rename(a, b, (err) => (err ? reject(err) : resolve()));
      } catch (err) {
        reject(err);
      }
    }),
  };
}

/** Write the phone keys into ~/.ssh/authorized_keys on the server of `client`. */
async function syncAuthorizedKeys(client, { devices, port, agentId }) {
  const sftp = await new Promise((resolve, reject) => client.sftp((err, s) => (err ? reject(err) : resolve(s))));
  const ops = sftpOps(sftp);
  try {
    const home = await ops.realpath('.');
    const dir = posix.join(home, '.ssh');
    const file = posix.join(dir, 'authorized_keys');
    try {
      await ops.stat(dir);
    } catch (_) {
      await ops.mkdir(dir, { mode: 0o700 });
    }
    let current = '';
    let exists = true;
    try {
      current = (await ops.readFile(file)).toString('utf8');
    } catch (err) {
      if (err.code !== 2) throw err; // 2 = no such file
      exists = false;
    }
    const next = updateAuthorizedKeys(current, { devices, port, agentId });
    if (next === current) return { changed: false };
    if (exists) {
      // One backup of the file as it was before Hostdeck first touched it.
      const backup = `${file}.before-hostdeck`;
      try {
        await ops.stat(backup);
      } catch (_) {
        await ops.writeFile(backup, current, { mode: 0o600 });
      }
    }
    const tmp = `${file}.hostdeck-${crypto.randomBytes(4).toString('hex')}`;
    await ops.writeFile(tmp, next, { mode: 0o600 });
    try {
      await ops.chmod(tmp, 0o600);
      await ops.posixRename(tmp, file);
    } catch (_) {
      // Servers without atomic rename: write the full content in place.
      await ops.writeFile(file, next, { mode: 0o600 });
      try { await ops.unlink(tmp); } catch (__) { /* ignore */ }
    }
    return { changed: true };
  } finally {
    sftp.end();
  }
}

class Relay extends EventEmitter {
  /**
   * @param {object} opts
   * @param {import('../ssh').SshManager} opts.ssh
   * @param {(stream: import('stream').Duplex) => void} opts.onConnection incoming phone connection
   */
  constructor({ ssh, onConnection }) {
    super();
    this.ssh = ssh;
    this.onConnection = onConnection;
    this.serverId = null;
    this.port = null;
    this.conn = null;
    this.state = 'off';
    this.message = '';
    this.timer = null;
    this.retryDelay = 5000;
    this.generation = 0;
  }

  status() {
    return { serverId: this.serverId, port: this.port, state: this.state, message: this.message };
  }

  _set(state, message = '') {
    this.state = state;
    this.message = message;
    this.emit('status', this.status());
  }

  /**
   * Start forwarding through `serverId`. `interactive` lets the first attempt
   * ask for a password or host key confirmation; reconnects never ask.
   * `onPortChange(port)` is called when the server refused the port and a
   * new one had to be picked.
   */
  async start(serverId, port, { interactive = false, getDevices, agentId, onPortChange } = {}) {
    this.stop();
    this.serverId = serverId;
    this.port = port || randomPort();
    this.getDevices = getDevices;
    this.agentId = agentId;
    this.onPortChange = onPortChange;
    this.retryDelay = 5000;
    return this._connect(interactive, this.generation);
  }

  stop() {
    this.generation += 1;
    clearTimeout(this.timer);
    this.timer = null;
    if (this.conn) {
      const { client, jumps } = this.conn;
      this.conn = null;
      try { client.end(); } catch (_) { /* ignore */ }
      for (const j of jumps) { try { j.end(); } catch (_) { /* ignore */ } }
    }
    if (this.serverId) this._set('off');
    this.serverId = null;
  }

  /** Re-write the phone keys on the server (after pairing or removing a phone). */
  async syncKeys() {
    if (!this.conn || this.state !== 'online') return { changed: false, offline: true };
    return syncAuthorizedKeys(this.conn.client, { devices: this.getDevices(), port: this.port, agentId: this.agentId });
  }

  async _connect(interactive, gen) {
    this._set('connecting');
    let conn;
    try {
      conn = await this.ssh.openDedicated(this.serverId, { interactive });
    } catch (err) {
      if (gen !== this.generation) return null;
      this._set('error', err.message);
      this._retry(gen);
      if (interactive) throw err;
      return null;
    }
    if (gen !== this.generation) {
      conn.client.end();
      return null;
    }
    this.conn = conn;
    const { client } = conn;
    client.on('tcp connection', (info, accept) => {
      const stream = accept();
      if (stream) this.onConnection(stream, info);
    });
    client.on('close', () => {
      if (gen !== this.generation || this.conn !== conn) return;
      this.conn = null;
      this._set('error', 'Connection to the server was lost. Reconnecting…');
      this._retry(gen);
    });
    client.on('error', () => { /* handled by close */ });

    // Bind the tunnel port, picking another one if it is taken.
    let bound = false;
    for (let attempt = 0; attempt < 3 && !bound; attempt += 1) {
      try {
        await new Promise((resolve, reject) => client.forwardIn('127.0.0.1', this.port, (err) => (err ? reject(err) : resolve())));
        bound = true;
      } catch (_) {
        this.port = randomPort();
        if (this.onPortChange) this.onPortChange(this.port);
      }
    }
    if (!bound) {
      const msg = 'The server refused to forward a port. Check that AllowTcpForwarding is not set to "no" in its sshd_config.';
      this.conn = null;
      client.end();
      this._set('error', msg);
      this._retry(gen, 60000);
      if (interactive) throw new Error(msg);
      return null;
    }

    try {
      await syncAuthorizedKeys(client, { devices: this.getDevices(), port: this.port, agentId: this.agentId });
    } catch (err) {
      const msg = `Could not add your phone to ~/.ssh/authorized_keys on the server: ${err.message}`;
      this._set('error', msg);
      if (interactive) throw new Error(msg);
      return null;
    }
    this.retryDelay = 5000;
    this._set('online');
    return { port: this.port };
  }

  _retry(gen, delay) {
    clearTimeout(this.timer);
    const wait = delay || this.retryDelay;
    this.retryDelay = Math.min(this.retryDelay * 2, 60000);
    this.timer = setTimeout(() => {
      if (gen === this.generation) this._connect(false, gen).catch(() => null);
    }, wait);
    if (this.timer.unref) this.timer.unref();
  }
}

module.exports = { Relay, updateAuthorizedKeys, keyLine, syncAuthorizedKeys, randomPort, MARK };
