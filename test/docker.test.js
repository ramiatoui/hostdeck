const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { parseDocker, parsePorts, DOCKER_COMMAND, shellCommand, logsCommand, updateOutcome, withoutMarks } = require('../src/main/docker');
const { SshManager } = require('../src/main/ssh');
const { makeStore, tempDir } = require('./helpers/env');
const { startServer } = require('./helpers/fake-server');

const posixOnly = process.platform === 'win32' ? 'POSIX shell' : false;
const M = '@@hostdeck-docker@@';

const PS = [
  { ID: 'a1b2c3d4e5f6aaaa', Names: 'shop-web-1', Image: 'nginx:1.27', State: 'running', Status: 'Up 3 days (healthy)', Ports: '0.0.0.0:80->80/tcp, :::80->80/tcp, 0.0.0.0:443->443/tcp', Networks: 'shop_default', Labels: 'com.docker.compose.project=shop,com.docker.compose.service=web,com.docker.compose.project.working_dir=/srv/shop,com.docker.compose.project.config_files=/srv/shop/compose.yml,/srv/shop/compose.prod.yml' },
  { ID: 'b2c3d4e5f6a1bbbb', Names: 'shop-db-1', Image: 'postgres:16', State: 'running', Status: 'Up 3 days (unhealthy)', Ports: '5432/tcp', Networks: 'shop_default', Labels: 'com.docker.compose.project=shop,com.docker.compose.service=db,com.docker.compose.project.working_dir=/srv/shop' },
  { ID: 'c3d4e5f6a1b2cccc', Names: 'old-job', Image: 'busybox', State: 'exited', Status: 'Exited (1) 2 hours ago', Ports: '', Networks: 'bridge', Labels: '' },
];
const STATS = [
  { Name: 'shop-web-1', ID: 'a1b2c3d4e5f6', CPUPerc: '1.25%', MemUsage: '12.5MiB / 1.94GiB', MemPerc: '0.63%', NetIO: '1MB / 2MB', BlockIO: '0B / 0B', PIDs: '5' },
  { Name: 'shop-db-1', ID: 'b2c3d4e5f6a1', CPUPerc: '0.10%', MemUsage: '180MiB / 1.94GiB', MemPerc: '9.06%', NetIO: '0B / 0B', BlockIO: '0B / 0B', PIDs: '12' },
];
const sample = () => `${M}mode docker\n${PS.map((p) => JSON.stringify(p)).join('\n')}\n${M}stats\n${STATS.map((s) => JSON.stringify(s)).join('\n')}\n`;

test('containers: state, health, compose project, ports and usage', () => {
  const r = parseDocker(sample());
  assert.strictEqual(r.status, 'ok');
  assert.strictEqual(r.mode, 'docker');
  assert.deepStrictEqual(r.containers.map((c) => c.name), ['old-job', 'shop-db-1', 'shop-web-1'], 'containers without a project first, then by project and name');
  const web = r.containers.find((c) => c.name === 'shop-web-1');
  assert.strictEqual(web.health, 'healthy');
  assert.strictEqual(web.project, 'shop');
  assert.strictEqual(web.service, 'web');
  assert.strictEqual(web.workingDir, '/srv/shop');
  assert.deepStrictEqual(web.ports.map((p) => `${p.hostPort}>${p.port}`), ['80>80', '443>443'], 'IPv4 and IPv6 of one port count once');
  assert.strictEqual(web.usage.cpu, 1.25);
  assert.strictEqual(web.usage.memUsage, '12.5MiB / 1.94GiB');
  const db = r.containers.find((c) => c.name === 'shop-db-1');
  assert.strictEqual(db.health, 'unhealthy');
  assert.deepStrictEqual(db.ports, [{ hostIp: '', hostPort: null, port: 5432, proto: 'tcp', published: false }]);
  const old = r.containers.find((c) => c.name === 'old-job');
  assert.strictEqual(old.state, 'exited');
  assert.strictEqual(old.usage, null);
  assert.strictEqual(old.project, '');
});

test('containers: Docker missing or not allowed', () => {
  assert.strictEqual(parseDocker(`${M}missing\n`).status, 'missing');
  const denied = parseDocker(`${M}denied\npermission denied while trying to connect to the Docker daemon socket\n`);
  assert.strictEqual(denied.status, 'denied');
  assert.match(denied.message, /docker group/);
  assert.match(denied.detail, /permission denied/);
  assert.deepStrictEqual(parseDocker(`${M}mode sudo -n docker\n${M}stats\n`), { status: 'ok', mode: 'sudo -n docker', message: '', containers: [] });
});

test('ports: ranges, IPv6 and bad input', () => {
  assert.deepStrictEqual(parsePorts('127.0.0.1:8080->80/tcp').map((p) => [p.hostIp, p.hostPort, p.port]), [['127.0.0.1', 8080, 80]]);
  assert.deepStrictEqual(parsePorts('[::]:5000->5000/udp').map((p) => [p.hostIp, p.proto]), [['::', 'udp']]);
  assert.deepStrictEqual(parsePorts('garbage, , 80/tcp').map((p) => p.port), [80]);
});

test('container names are quoted for the shell', () => {
  assert.match(shellCommand("web'; rm -rf /"), /exec -it 'web'\\''; rm -rf \/'/);
});

function fakeDocker({ denied = false } = {}) {
  const dir = tempDir('hostdeck-fake-docker-');
  fs.writeFileSync(path.join(dir, 'ps.jsonl'), `${PS.map((p) => JSON.stringify(p)).join('\n')}\n`);
  fs.writeFileSync(path.join(dir, 'stats.jsonl'), `${STATS.map((s) => JSON.stringify(s)).join('\n')}\n`);
  const sh = ['#!/bin/sh', `D=${JSON.stringify(dir)}`,
    denied ? 'echo "permission denied while trying to connect to the Docker daemon socket" >&2; exit 1' : '',
    'case "$1" in',
    '  ps) if [ "$2" = "-q" ]; then exit 0; fi; cat "$D/ps.jsonl";;',
    '  stats) cat "$D/stats.jsonl";;',
    '  logs) echo "args: $*"; echo "GET /health 200"',
    '    if [ -f "$D/slow" ]; then echo $$ > "$D/follow.pid"; echo waiting; exec sleep 60; fi;;',
    '  inspect) case "$3" in',
    '    *LogConfig*) cat "$D/driver" 2>/dev/null || echo json-file;;',
    '    *LogPath*) echo "$D/logs/$4-json.log";;',
    '    *State.Running*) echo true;;',
    '    *Config.Image*) echo "nginx:1.27";;',
    '    *) cat "$D/current";;',
    '    esac;;',
    '  image) cat "$D/latest";;',
    '  pull) echo "pulling $2"; if [ -f "$D/newer" ]; then cp "$D/newer" "$D/latest"; fi; echo "pull $2" >> "$D/actions.log";;',
    '  compose) shift; [ "$1" = version ] && exit 0; echo "compose $* in $(pwd)" >> "$D/actions.log";',
    '    case " $* " in *" pull "*) echo "Pulling web"; if [ -f "$D/newer" ]; then cp "$D/newer" "$D/latest"; fi;; *" up "*) cp "$D/latest" "$D/current";; esac;;',
    '  start|stop|restart) echo "$2"; echo "$1 $2" >> "$D/actions.log";;',
    '  exec) echo "inside container $3";;',
    'esac'].join('\n');
  fs.writeFileSync(path.join(dir, 'docker'), `${sh}\n`, { mode: 0o755 });
  fs.mkdirSync(path.join(dir, 'logs'));
  fs.writeFileSync(path.join(dir, 'current'), 'sha256:old\n');
  fs.writeFileSync(path.join(dir, 'latest'), 'sha256:old\n');
  // A sudo that refuses, like `sudo -n` without a NOPASSWD rule.
  fs.writeFileSync(path.join(dir, 'sudo'), '#!/bin/sh\necho "sudo: a password is required" >&2\nexit 1\n', { mode: 0o755 });
  return dir;
}

async function withServer(opts, fn) {
  const dir = fakeDocker(opts);
  const prevPath = process.env.PATH;
  process.env.PATH = `${dir}${path.delimiter}${prevPath}`;
  const srv = await startServer({ root: tempDir('hostdeck-docker-srv-'), user: { username: 'u', password: 'p' } });
  const { store } = makeStore();
  const ssh = new SshManager({ store, prompt: async (kind) => (kind === 'hostkey' ? 'trust' : null) });
  const s = await store.upsertServer({ name: 'docker-host', host: '127.0.0.1', port: srv.port, username: 'u', auth: 'password', password: 'p' });
  try {
    await ssh.connect(s.id);
    await fn({ ssh, id: s.id, dir });
  } finally {
    ssh.disconnectAll();
    await srv.close();
    process.env.PATH = prevPath;
  }
}

test('over SSH: list, logs, restart and a shell in a container', { skip: posixOnly }, async () => {
  await withServer({}, async ({ ssh, id, dir }) => {
    const list = await ssh.docker(id);
    assert.strictEqual(list.status, 'ok');
    assert.strictEqual(list.containers.length, 3);
    assert.strictEqual(list.containers.find((c) => c.name === 'shop-db-1').usage.memPercent, 9.06);

    const logs = await ssh.dockerLogs(id, 'shop-web-1', 50);
    assert.match(logs, /args: logs --tail 50 --timestamps shop-web-1/);

    await ssh.dockerAction(id, 'restart', 'shop-web-1');
    assert.strictEqual(fs.readFileSync(path.join(dir, 'actions.log'), 'utf8'), 'restart shop-web-1\n');
    await assert.rejects(ssh.dockerAction(id, 'rm', 'shop-web-1'), /Unknown action/);

    const out = await new Promise((resolve, reject) => {
      let buf = '';
      const onData = ({ data }) => { buf += data; };
      ssh.on('shell:data', onData);
      ssh.once('shell:exit', () => { ssh.off('shell:data', onData); resolve(buf); });
      ssh.openShell(id, { container: 'shop-db-1' }).catch(reject);
    });
    assert.match(out, /inside container shop-db-1/);
  });
});

test('over SSH: a user who may not use Docker gets a clear message', { skip: posixOnly }, async () => {
  await withServer({ denied: true }, async ({ ssh, id }) => {
    const list = await ssh.docker(id);
    assert.strictEqual(list.status, 'denied');
    assert.match(list.detail, /permission denied/);
  });
});

test('the command works in a POSIX shell without Docker', { skip: posixOnly }, () => {
  const { execFileSync } = require('child_process');
  // Only an empty folder on PATH: no docker at all.
  const out = execFileSync('/bin/sh', ['-c', DOCKER_COMMAND], { env: { PATH: tempDir('hostdeck-nodocker-') } }).toString();
  assert.strictEqual(parseDocker(out).status, 'missing');
});

test('compose config files and log options', () => {
  const web = parseDocker(sample()).containers.find((c) => c.name === 'shop-web-1');
  assert.deepStrictEqual(web.configFiles, ['/srv/shop/compose.yml', '/srv/shop/compose.prod.yml'], 'a label value with commas');
  assert.match(logsCommand('web', { lines: 100, since: '1d' }), /logs --tail 100 --since 24h --timestamps 'web'/);
  assert.match(logsCommand('web', { lines: 99999, since: '1h; rm -rf /' }), /logs --tail 5000 --timestamps 'web'/, 'bad values are dropped');
  assert.strictEqual(withoutMarks('a\n@@hostdeck-docker@@updated\nb\n'), 'a\nb\n');
  assert.strictEqual(updateOutcome('x\n@@hostdeck-docker@@uptodate\n'), 'uptodate');
});

function streamed(ssh, start) {
  const runId = `t-${Math.random()}`;
  let out = '';
  const onData = (e) => { if (e.runId === runId) out += e.data; };
  ssh.on('exec:data', onData);
  return start(runId).then((info) => { ssh.off('exec:data', onData); return { out, code: info.code }; });
}

test('over SSH: follow and clear logs', { skip: posixOnly }, async () => {
  await withServer({}, async ({ ssh, id, dir }) => {
    const follow = await streamed(ssh, (runId) => ssh.dockerFollow(id, 'shop-web-1', { lines: 100, since: '10m' }, runId));
    assert.match(follow.out, /args: logs -f --tail 100 --since 10m --timestamps shop-web-1/);

    // Stopping a follow ends `docker logs -f` on the server right away.
    fs.writeFileSync(path.join(dir, 'slow'), '');
    const runId = 'follow-stop';
    let got = '';
    const onData = (e) => { if (e.runId === runId) got += e.data; };
    ssh.on('exec:data', onData);
    const done = ssh.dockerFollow(id, 'shop-db-1', { lines: 10 }, runId);
    for (let i = 0; i < 50 && !got.includes('waiting'); i++) await new Promise((r) => setTimeout(r, 100));
    assert.match(got, /waiting/);
    ssh.cancelExec(runId);
    await done;
    ssh.off('exec:data', onData);
    let alive = true;
    for (let i = 0; i < 30 && alive; i++) {
      await new Promise((r) => setTimeout(r, 100));
      alive = fs.existsSync(path.join(dir, 'follow.pid')) && (() => { try { process.kill(Number(fs.readFileSync(path.join(dir, 'follow.pid'), 'utf8')), 0); return true; } catch (_) { return false; } })();
    }
    assert.strictEqual(alive, false, 'docker logs -f was stopped');
    assert.ok(!ssh.store.getHistory || !JSON.stringify(ssh.store.data.history || {}).includes('logs -f'), 'not added to the command history');

    const log = path.join(dir, 'logs', 'shop-web-1-json.log');
    fs.writeFileSync(log, '{"log":"old line"}\n');
    fs.writeFileSync(`${log}.1`, 'rotated');
    const r = await ssh.dockerClearLogs(id, 'shop-web-1');
    assert.deepStrictEqual(r, { ok: true, message: 'Logs cleared.' });
    assert.strictEqual(fs.readFileSync(log, 'utf8'), '');
    assert.ok(!fs.existsSync(`${log}.1`), 'rotated files go too');
    assert.match(fs.readFileSync(path.join(dir, 'actions.log'), 'utf8'), /stop shop-web-1\nstart shop-web-1\n$/, 'stopped while emptied, then started');

    fs.writeFileSync(path.join(dir, 'driver'), 'journald\n');
    const j = await ssh.dockerClearLogs(id, 'shop-web-1');
    assert.strictEqual(j.ok, false);
    assert.match(j.message, /journald/);
  });
});

test('over SSH: pull and update a Compose service, or just pull', { skip: posixOnly }, async () => {
  await withServer({}, async ({ ssh, id, dir }) => {
    const appDir = tempDir('hostdeck-app-');
    const web = { name: 'shop-web-1', image: 'nginx:1.27', project: 'shop', service: 'web', workingDir: appDir, configFiles: [`${appDir}/compose.yml`, `${appDir}/compose.prod.yml`] };
    const actions = () => (fs.existsSync(path.join(dir, 'actions.log')) ? fs.readFileSync(path.join(dir, 'actions.log'), 'utf8') : '');

    let r = await streamed(ssh, (runId) => ssh.dockerUpdate(id, web, runId));
    assert.strictEqual(updateOutcome(r.out), 'uptodate', r.out);
    assert.strictEqual(r.code, 0);
    assert.doesNotMatch(actions(), / up /, 'nothing is recreated when the image did not change');

    fs.writeFileSync(path.join(dir, 'newer'), 'sha256:new\n');
    r = await streamed(ssh, (runId) => ssh.dockerUpdate(id, web, runId));
    assert.strictEqual(updateOutcome(r.out), 'updated', r.out);
    assert.match(r.out, /\$ docker compose up -d --no-deps web/);
    const realApp = fs.realpathSync(appDir);
    assert.ok(actions().includes(`compose -p shop -f ${appDir}/compose.yml -f ${appDir}/compose.prod.yml up -d --no-deps web in `), actions());
    assert.ok(actions().includes(realApp) || actions().includes(appDir), 'runs in the app folder');

    fs.writeFileSync(path.join(dir, 'current'), 'sha256:old\n');
    fs.writeFileSync(path.join(dir, 'latest'), 'sha256:old\n');
    r = await streamed(ssh, (runId) => ssh.dockerUpdate(id, { name: 'uptime-kuma', image: 'nginx:1.27' }, runId));
    assert.strictEqual(updateOutcome(r.out), 'pulled', r.out);
    assert.match(actions(), /pull nginx:1\.27/);
  });
});
