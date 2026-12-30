// Phone access: the desktop agent tested with a real SSH client playing the
// phone, plus the relay through a (fake) server of the user's.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const net = require('net');
const path = require('path');
const { Client, utils } = require('ssh2');
const { PhoneAgent, fingerprint } = require('../src/main/agent');
const { PathMapper } = require('../src/main/agent/sftp-server');
const { updateAuthorizedKeys, keyLine } = require('../src/main/agent/relay');
const { SshManager } = require('../src/main/ssh');
const { makeStore, tempDir, generateKeys } = require('./helpers/env');
const { startServer } = require('./helpers/fake-server');

const posixOnly = process.platform === 'win32' ? 'POSIX shell' : false;

function freePort() {
  return new Promise((resolve) => {
    const s = net.createServer().listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

function decodeLink(link) {
  const d = new URL(link).searchParams.get('d');
  return JSON.parse(Buffer.from(d.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'));
}

/** Connect like the phone does. Resolves the client, or rejects. */
function phoneConnect({ port, sock, username, key, expectFingerprint }) {
  return new Promise((resolve, reject) => {
    const c = new Client();
    let seen = null;
    c.on('ready', () => resolve(Object.assign(c, { hostFingerprint: seen })));
    c.on('error', reject);
    c.connect({
      host: '127.0.0.1',
      port,
      sock,
      username,
      privateKey: key,
      readyTimeout: 10000,
      hostVerifier: (k) => {
        seen = fingerprint(k);
        return !expectFingerprint || seen === expectFingerprint;
      },
    });
  });
}

function run(client, command, { pty } = {}) {
  return new Promise((resolve, reject) => {
    client.exec(command, pty ? { pty } : {}, (err, stream) => {
      if (err) return reject(err);
      let out = '';
      let errOut = '';
      let code = null;
      stream.on('data', (d) => { out += d; });
      stream.stderr.on('data', (d) => { errOut += d; });
      stream.on('exit', (c) => { code = c; });
      stream.on('close', () => resolve({ out, err: errOut, code }));
      return null;
    });
  });
}

async function setup({ approve = async () => true, locked = false } = {}) {
  const home = tempDir('hostdeck-agent-home-');
  const prevHome = process.env.HOME;
  process.env.HOME = home;
  const { store } = makeStore();
  const ssh = new SshManager({ store, prompt: async () => null });
  const calls = [];
  const agent = new PhoneAgent({
    store,
    ssh,
    approve: async (kind, info) => {
      calls.push({ kind, info });
      return approve(kind, info);
    },
    isLocked: () => locked,
    appVersion: '0.5.0',
  });
  store.data.agent = { enabled: true, lan: true, port: await freePort() };
  await agent.start();
  const phoneKey = generateKeys();
  const cleanup = async () => {
    await agent.stop();
    process.env.HOME = prevHome;
  };
  return { store, ssh, agent, calls, home, phoneKey, cleanup };
}

async function pair(ctx, name = 'Test Phone') {
  const { link, payload } = await ctx.agent.startPairing();
  assert.ok(link.startsWith('hostdeck://pair?d='));
  assert.deepStrictEqual(decodeLink(link), payload);
  const client = await phoneConnect({
    port: payload.p,
    username: `pair:${payload.t}:${encodeURIComponent(name)}`,
    key: ctx.phoneKey.private,
    expectFingerprint: payload.k,
  });
  return { client, payload };
}

test('pairing: QR link, approval, then the phone signs in with its key only', { skip: posixOnly }, async () => {
  const ctx = await setup();
  try {
    const { client, payload } = await pair(ctx);
    assert.strictEqual(client.hostFingerprint, payload.k);
    assert.strictEqual(ctx.calls[0].kind, 'pair');
    assert.strictEqual(ctx.calls[0].info.name, 'Test Phone');
    const info = JSON.parse((await run(client, 'hostdeck:info')).out);
    assert.strictEqual(info.id, payload.id);
    assert.ok(info.deviceId);
    assert.strictEqual(info.home, ctx.home);
    client.end();

    const status = ctx.agent.status();
    assert.strictEqual(status.devices.length, 1);
    assert.strictEqual(status.devices[0].name, 'Test Phone');
    assert.strictEqual(status.pairing, null);

    // The code works once only.
    await assert.rejects(phoneConnect({ port: payload.p, username: `pair:${payload.t}:Again`, key: generateKeys().private }));

    // The paired key signs in without any code; other keys do not.
    const again = await phoneConnect({ port: payload.p, username: 'hostdeck', key: ctx.phoneKey.private, expectFingerprint: payload.k });
    const r = await run(again, 'echo hello from $USER-less shell');
    assert.strictEqual(r.code, 0);
    assert.match(r.out, /hello from/);
    again.end();
    await assert.rejects(phoneConnect({ port: payload.p, username: 'hostdeck', key: generateKeys().private }));

    // Removing the phone ends its access.
    await ctx.agent.removeDevice(status.devices[0].id);
    await assert.rejects(phoneConnect({ port: payload.p, username: 'hostdeck', key: ctx.phoneKey.private }));
  } finally {
    await ctx.cleanup();
  }
});

test('pairing is refused when declined on the computer, expired, or while locked', { skip: posixOnly }, async () => {
  const declined = await setup({ approve: async () => false });
  try {
    await assert.rejects(pair(declined));
    assert.strictEqual(declined.agent.status().devices.length, 0);
  } finally {
    await declined.cleanup();
  }

  const locked = await setup({ locked: true });
  try {
    await assert.rejects(pair(locked));
    assert.strictEqual(locked.calls.length, 0, 'no approval dialog while locked');
  } finally {
    await locked.cleanup();
  }

  const expired = await setup();
  try {
    const { payload } = await expired.agent.startPairing();
    expired.agent.pairing.expiresAt = Date.now() - 1;
    await assert.rejects(phoneConnect({ port: payload.p, username: `pair:${payload.t}:X`, key: expired.phoneKey.private }));
  } finally {
    await expired.cleanup();
  }
});

test('commands: exit codes, stderr and a real terminal with resize', { skip: posixOnly }, async () => {
  const ctx = await setup();
  try {
    const { client } = await pair(ctx);
    const r = await run(client, 'echo out; echo err 1>&2; exit 3');
    assert.strictEqual(r.out.trim(), 'out');
    assert.strictEqual(r.err.trim(), 'err');
    assert.strictEqual(r.code, 3);

    const pwd = await run(client, 'pwd');
    assert.strictEqual(fs.realpathSync(pwd.out.trim()), fs.realpathSync(ctx.home));

    const health = JSON.parse((await run(client, 'hostdeck:health')).out);
    assert.ok(health.memory && health.memory.total > 0);
    assert.ok(health.uptimeSec > 0);

    // Interactive shell on a pseudo-terminal.
    const out = await new Promise((resolve, reject) => {
      client.shell({ cols: 100, rows: 30, term: 'xterm-256color' }, (err, stream) => {
        if (err) return reject(err);
        let buf = '';
        stream.on('data', (d) => { buf += d; });
        stream.on('close', () => resolve(buf));
        setTimeout(() => stream.setWindow(40, 120, 0, 0), 300);
        setTimeout(() => stream.write('stty size; tty; exit\n'), 800);
        return null;
      });
    });
    assert.match(out, /40 120/);
    assert.match(out, /\/dev\/(pts|ttys)/);
    client.end();
  } finally {
    await ctx.cleanup();
  }
});

test('closing a command channel stops everything the command started', { skip: posixOnly }, async () => {
  const ctx = await setup();
  try {
    const { client } = await pair(ctx);
    const dir = tempDir('hostdeck-agent-kill-');
    const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (_) { return false; } };
    const pidOf = async (file) => {
      for (let i = 0; i < 50; i++) {
        if (fs.existsSync(file) && fs.readFileSync(file, 'utf8').trim()) return Number(fs.readFileSync(file, 'utf8'));
        await new Promise((r) => setTimeout(r, 100));
      }
      throw new Error(`no pid in ${file}`);
    };
    const openAndClose = (command, pidFile) => new Promise((resolve, reject) => {
      client.exec(command, async (err, stream) => {
        if (err) return reject(err);
        stream.on('data', () => {});
        stream.stderr.on('data', () => {});
        try {
          const pid = await pidOf(pidFile);
          const closed = new Promise((r) => stream.on('close', r));
          stream.close();
          await closed;
          resolve(pid);
        } catch (e) { reject(e); }
        return null;
      });
    });
    // A background job holding the output open, like `docker logs -f &`.
    const bg = await openAndClose(`sleep 300 & echo $! > ${dir}/bg.pid; wait`, path.join(dir, 'bg.pid'));
    // The follow pattern: a watcher that ends the job when input closes.
    const watched = await openAndClose(`exec 3<&0; sleep 301 & P=$!; echo $P > ${dir}/w.pid; ( cat <&3 >/dev/null 2>&1; kill $P 2>/dev/null ) >/dev/null 2>&1 & wait $P`, path.join(dir, 'w.pid'));
    let left = [bg, watched];
    for (let i = 0; i < 30 && left.some(alive); i++) await new Promise((r) => setTimeout(r, 100));
    left = left.filter(alive);
    for (const pid of left) try { process.kill(pid); } catch (_) { /* gone */ }
    assert.deepStrictEqual(left, [], 'background processes were stopped');

    // A job left running on purpose survives a command that finished.
    const kept = await run(client, `nohup sleep 302 >/dev/null 2>&1 & echo $!`);
    const keptPid = Number(kept.out.trim());
    await new Promise((r) => setTimeout(r, 600));
    assert.ok(alive(keptPid), 'nohup job keeps running');
    process.kill(keptPid);
    client.end();
  } finally {
    await ctx.cleanup();
  }
});

test('copying servers to the phone needs approval and includes secrets', { skip: posixOnly }, async () => {
  let allow = false;
  const ctx = await setup({ approve: async (kind) => (kind === 'pair' ? true : allow) });
  try {
    const keyFile = path.join(ctx.home, 'id_test');
    const key = generateKeys();
    fs.writeFileSync(keyFile, key.private);
    await ctx.store.upsertServer({ name: 'db', host: '10.0.0.5', username: 'ubuntu', auth: 'password', password: 's3cret' });
    await ctx.store.upsertServer({ name: 'web', host: 'web.example', username: 'deploy', auth: 'key', keyPath: keyFile });
    ctx.store.trustHost('10.0.0.5', 22, { type: 'ssh-ed25519', fingerprint: 'SHA256:abc' });
    const { client } = await pair(ctx);

    const denied = await run(client, 'hostdeck:servers');
    assert.strictEqual(denied.code, 2);
    assert.strictEqual(denied.out, '');

    allow = true;
    const ok = await run(client, 'hostdeck:servers');
    assert.strictEqual(ok.code, 0);
    const data = JSON.parse(ok.out);
    const db = data.servers.find((s) => s.name === 'db');
    const web = data.servers.find((s) => s.name === 'web');
    assert.strictEqual(db.password, 's3cret');
    assert.deepStrictEqual(db.hostKey, { type: 'ssh-ed25519', fingerprint: 'SHA256:abc' });
    assert.strictEqual(web.keyText, key.private, 'key file contents are sent');
    assert.strictEqual(ctx.calls.filter((c) => c.kind === 'servers').length, 2);
    client.end();
  } finally {
    await ctx.cleanup();
  }
});

test('files: browse, read, write, rename and delete in the home folder', { skip: posixOnly }, async () => {
  const ctx = await setup();
  try {
    fs.writeFileSync(path.join(ctx.home, 'notes.txt'), 'hello');
    fs.mkdirSync(path.join(ctx.home, 'projects'));
    const { client } = await pair(ctx);
    const sftp = await new Promise((resolve, reject) => client.sftp((e, s) => (e ? reject(e) : resolve(s))));
    const p = (fn, ...args) => new Promise((resolve, reject) => sftp[fn](...args, (e, v) => (e ? reject(e) : resolve(v))));

    assert.strictEqual(await p('realpath', '.'), ctx.home);
    const names = (await p('readdir', ctx.home)).map((e) => e.filename).sort();
    assert.deepStrictEqual(names, ['notes.txt', 'projects']);
    const entry = (await p('readdir', ctx.home)).find((e) => e.filename === 'projects');
    assert.match(entry.longname, /^d/);
    assert.strictEqual((await p('readFile', `${ctx.home}/notes.txt`)).toString(), 'hello');

    await p('writeFile', `${ctx.home}/projects/new.sh`, 'echo hi\n');
    assert.strictEqual(fs.readFileSync(path.join(ctx.home, 'projects', 'new.sh'), 'utf8'), 'echo hi\n');
    await p('chmod', `${ctx.home}/projects/new.sh`, 0o755);
    assert.strictEqual(fs.statSync(path.join(ctx.home, 'projects', 'new.sh')).mode & 0o777, 0o755);

    await assert.rejects(p('rename', `${ctx.home}/notes.txt`, `${ctx.home}/projects/new.sh`), 'does not replace files');
    await p('rename', `${ctx.home}/notes.txt`, `${ctx.home}/projects/notes.txt`);
    await p('mkdir', `${ctx.home}/empty`);
    await p('rmdir', `${ctx.home}/empty`);
    await p('unlink', `${ctx.home}/projects/notes.txt`);
    assert.deepStrictEqual(fs.readdirSync(path.join(ctx.home, 'projects')), ['new.sh']);
    await assert.rejects(p('stat', `${ctx.home}/missing`));

    // A big file arrives intact.
    const big = Buffer.alloc(3 * 1024 * 1024 + 17, 7);
    await p('writeFile', `${ctx.home}/big.bin`, big);
    assert.ok((await p('readFile', `${ctx.home}/big.bin`)).equals(big));
    client.end();
  } finally {
    await ctx.cleanup();
  }
});

test('the computer is a jump host for the phone (Vagrant machines and other local hosts)', { skip: posixOnly }, async () => {
  const ctx = await setup();
  const vm = await startServer({ root: tempDir('hostdeck-vm-'), user: { username: 'vagrant', password: 'vagrant' } });
  try {
    const { client } = await pair(ctx);
    const tunnel = await new Promise((resolve, reject) => client.forwardOut('127.0.0.1', 0, '127.0.0.1', vm.port, (e, s) => (e ? reject(e) : resolve(s))));
    const box = await new Promise((resolve, reject) => {
      const c = new Client();
      c.on('ready', () => resolve(c));
      c.on('error', reject);
      c.connect({ sock: tunnel, username: 'vagrant', password: 'vagrant', hostVerifier: () => true });
    });
    const r = await run(box, 'echo inside the vm');
    assert.strictEqual(r.out.trim(), 'inside the vm');
    box.end();
    // A closed port is refused cleanly.
    const closed = await freePort();
    await assert.rejects(new Promise((resolve, reject) => client.forwardOut('127.0.0.1', 0, '127.0.0.1', closed, (e, s) => (e ? reject(e) : resolve(s)))));
    client.end();
  } finally {
    await ctx.cleanup();
    await vm.close();
  }
});

test('Windows paths: drives under /C:/ and "/" lists drives', () => {
  const m = new PathMapper({ platform: 'win32', home: 'C:\\Users\\rami' });
  assert.strictEqual(m.normalize('.'), '/C:/Users/rami');
  assert.strictEqual(m.normalize('Documents'), '/C:/Users/rami/Documents');
  assert.strictEqual(m.toLocal('/C:/Users/rami/a.txt'), 'C:\\Users\\rami\\a.txt');
  assert.strictEqual(m.toLocal('/c:'), 'C:\\');
  assert.strictEqual(m.toLocal('C:/Windows'), 'C:\\Windows');
  assert.strictEqual(m.normalize('/C:/Users/rami/..'), '/C:/Users');
  assert.strictEqual(m.normalize('/C:/..'), '/');
  assert.strictEqual(m.toLocal('/'), null);
  assert.strictEqual(m.toLocal('/etc/passwd'), undefined);
  assert.strictEqual(m.toRemote('D:\\data\\x'), '/D:/data/x');
  const u = new PathMapper({ platform: 'linux', home: '/home/rami' });
  assert.strictEqual(u.normalize('.'), '/home/rami');
  assert.strictEqual(u.toLocal('/etc/hosts'), '/etc/hosts');
});

test('authorized_keys: phone lines are restricted and other lines kept', () => {
  const devices = [{ id: 'd1', publicKey: 'ssh-ed25519 AAAAphone1' }, { id: 'd2', publicKey: 'ssh-ed25519 AAAAphone2' }];
  const before = 'ssh-rsa AAAAmine me@laptop\n# comment\n';
  const once = updateAuthorizedKeys(before, { devices, port: 30001, agentId: 'abc' });
  assert.ok(once.startsWith(before));
  assert.match(once, /restrict,port-forwarding,permitopen="127\.0\.0\.1:30001",command="[^"]+" ssh-ed25519 AAAAphone1 hostdeck-phone:abc:d1/);
  // Updating replaces this computer's lines only, also from another computer.
  const other = `${once}${keyLine({ id: 'x', publicKey: 'ssh-ed25519 AAAAother' }, 40000, 'zzz')}\n`;
  const twice = updateAuthorizedKeys(other, { devices: devices.slice(1), port: 30002, agentId: 'abc' });
  assert.ok(twice.startsWith(before));
  assert.ok(!twice.includes('AAAAphone1'));
  assert.ok(twice.includes('127.0.0.1:30002'));
  assert.ok(twice.includes('hostdeck-phone:zzz:x'));
  assert.strictEqual(updateAuthorizedKeys('', { devices: [], port: 1, agentId: 'abc' }), '');
});

test('relay: reach the computer through one of your servers', { skip: posixOnly }, async () => {
  const ctx = await setup();
  const root = tempDir('hostdeck-relay-');
  const srv = await startServer({ root, user: { username: 'ubuntu', password: 'pw', authorizedKeys: true } });
  try {
    const relayServer = await ctx.store.upsertServer({ name: 'relay', host: '127.0.0.1', port: srv.port, username: 'ubuntu', auth: 'password', password: 'pw' });
    // The phone pairs on the local network first.
    const { client } = await pair(ctx);
    client.end();

    // Unknown host key + no prompts: a background start fails cleanly.
    ctx.store.data.agent.relay = { serverId: relayServer.id, port: null };
    await assert.rejects(ctx.agent._startRelay(false).then(() => {
      if (ctx.agent.relay.state !== 'online') throw new Error(ctx.agent.relay.message);
    }));
    ctx.agent.relay.stop();

    // With the user present the host key is confirmed and the tunnel opens.
    ctx.ssh.prompt = async (kind) => (kind === 'hostkey' ? 'trust' : null);
    await ctx.agent.setRelay(relayServer.id);
    const st = ctx.agent.status().relay;
    assert.strictEqual(st.state, 'online', st.message);
    assert.ok(st.port >= 20000);

    const ak = fs.readFileSync(path.join(root, 'home', '.ssh', 'authorized_keys'), 'utf8');
    assert.match(ak, new RegExp(`permitopen="127\\.0\\.0\\.1:${st.port}"`));
    assert.ok(ak.includes(ctx.phoneKey.public.split(' ')[1]));

    // The phone: its own key on the relay server, then SSH to the computer
    // through 127.0.0.1:<port> there.
    const lan = await phoneConnect({ port: ctx.store.data.agent.port, username: 'hostdeck', key: ctx.phoneKey.private });
    const info = JSON.parse((await run(lan, 'hostdeck:info')).out);
    lan.end();
    assert.strictEqual(info.relay.tunnelPort, st.port);
    assert.strictEqual(info.relay.username, 'ubuntu');
    assert.ok(info.relay.hostKey.startsWith('SHA256:'));

    const hop = await phoneConnect({ port: srv.port, username: 'ubuntu', key: ctx.phoneKey.private, expectFingerprint: info.relay.hostKey });
    // The restricted key cannot run commands or reach other ports.
    await assert.rejects(run(hop, 'id'));
    await assert.rejects(new Promise((resolve, reject) => hop.forwardOut('127.0.0.1', 0, '127.0.0.1', srv.port, (e, s) => (e ? reject(e) : resolve(s)))));
    const tunnel = await new Promise((resolve, reject) => hop.forwardOut('127.0.0.1', 0, '127.0.0.1', st.port, (e, s) => (e ? reject(e) : resolve(s))));
    const computer = await phoneConnect({ sock: tunnel, username: 'hostdeck', key: ctx.phoneKey.private, expectFingerprint: (await ctx.agent.hostKeyFingerprint()) });
    const r = await run(computer, 'echo via relay');
    assert.strictEqual(r.out.trim(), 'via relay');
    computer.end();
    hop.end();

    // Removing the phone also removes its line on the server.
    await ctx.agent.removeDevice(ctx.agent.status().devices[0].id);
    const after = fs.readFileSync(path.join(root, 'home', '.ssh', 'authorized_keys'), 'utf8');
    assert.ok(!after.includes(ctx.phoneKey.public.split(' ')[1]));

    await ctx.agent.setRelay(null);
    assert.strictEqual(ctx.agent.status().relay, null);
  } finally {
    await ctx.cleanup();
    await srv.close();
  }
});

test('agent host key is stored encrypted and stays the same across restarts', { skip: posixOnly }, async () => {
  const ctx = await setup();
  try {
    const fp = await ctx.agent.hostKeyFingerprint();
    assert.ok(ctx.store.data.agent.hostKey.sealed);
    assert.ok(!JSON.stringify(ctx.store.data).includes('PRIVATE KEY'));
    const again = new PhoneAgent({ store: ctx.store, ssh: ctx.ssh, approve: async () => true });
    assert.strictEqual(await again.hostKeyFingerprint(), fp);
    assert.ok(!JSON.stringify(ctx.store.exportData()).includes('hostKey'));
    assert.ok(utils.parseKey(ctx.phoneKey.private));
    assert.ok(os.hostname());
  } finally {
    await ctx.cleanup();
  }
});
