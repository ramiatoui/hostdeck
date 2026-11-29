const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { findVagrantMachines, readMachineIndex, parseVagrantSshConfig } = require('../src/main/vagrant');
const { tempDir } = require('./helpers/env');

function fakeVagrant() {
  const home = tempDir('hostdeck-vagrant-home-');
  const projects = tempDir('hostdeck-vagrant-projects-');
  const web = path.join(projects, 'webapp');
  const lab = path.join(projects, 'lab');
  for (const [proj, name] of [[web, 'default'], [lab, 'db'], [lab, 'cache']]) {
    const dir = path.join(proj, '.vagrant', 'machines', name, 'virtualbox');
    fs.mkdirSync(dir, { recursive: true });
    if (name !== 'cache') fs.writeFileSync(path.join(dir, 'private_key'), '-----BEGIN OPENSSH PRIVATE KEY-----\nx\n');
  }
  fs.mkdirSync(path.join(home, 'insecure_private_keys'), { recursive: true });
  fs.writeFileSync(path.join(home, 'insecure_private_keys', 'vagrant.key.ed25519'), 'insecure');
  fs.mkdirSync(path.join(home, 'data', 'machine-index'), { recursive: true });
  const machine = (proj, name, state) => ({
    local_data_path: path.join(proj, '.vagrant'),
    name,
    provider: 'virtualbox',
    state,
    vagrantfile_path: proj,
    extra_data: { box: { name: 'bento/ubuntu-24.04' } },
  });
  fs.writeFileSync(path.join(home, 'data', 'machine-index', 'index'), JSON.stringify({
    version: 1,
    machines: {
      a1: machine(web, 'default', 'running'),
      b2: machine(lab, 'db', 'running'),
      c3: machine(lab, 'cache', 'poweroff'),
      d4: { name: 'broken' }, // no project: skipped
    },
  }));
  return { home, web, lab };
}

test('Vagrant machines: exact values from vagrant ssh-config', async () => {
  const { home, web, lab } = fakeVagrant();
  const calls = [];
  const run = async (args, { cwd }) => {
    calls.push([args.join(' '), cwd]);
    if (cwd === web) {
      return `Host default\n  HostName 127.0.0.1\n  User vagrant\n  Port 2200\n  UserKnownHostsFile /dev/null\n  StrictHostKeyChecking no\n  IdentityFile ${path.join(web, '.vagrant/machines/default/virtualbox/private_key')}\n  IdentityFile ${path.join(home, 'insecure_private_keys/vagrant.key.ed25519')}\n  IdentitiesOnly yes\n`;
    }
    throw new Error('The machine is not ready.');
  };
  const res = await findVagrantMachines({ home, run });
  assert.strictEqual(res.cliMissing, false);
  assert.deepStrictEqual(res.machines.map((m) => m.name), ['webapp', 'lab/db', 'lab/cache']);
  const [webm, db, cache] = res.machines;
  assert.strictEqual(webm.exact, true);
  assert.strictEqual(webm.port, 2200);
  assert.strictEqual(webm.username, 'vagrant');
  assert.ok(webm.keyPath.endsWith(path.join('default', 'virtualbox', 'private_key')), 'first IdentityFile wins');
  assert.strictEqual(webm.box, 'bento/ubuntu-24.04');
  // ssh-config failed: usual values and the machine's own key.
  assert.strictEqual(db.exact, false);
  assert.strictEqual(db.port, 2222);
  assert.ok(db.keyPath.endsWith(path.join('lab', '.vagrant', 'machines', 'db', 'virtualbox', 'private_key')));
  // Not running: not asked; falls back to Vagrant's shared key.
  assert.strictEqual(cache.state, 'poweroff');
  assert.ok(cache.keyPath.endsWith('vagrant.key.ed25519'));
  assert.deepStrictEqual(calls.filter((c) => c[1] === lab).map((c) => c[0]), ['ssh-config db'], 'only running machines are asked');
  assert.deepStrictEqual(calls.find((c) => c[1] === web)[0], 'ssh-config default');
});

test('Vagrant machines: without the vagrant command', async () => {
  const { home } = fakeVagrant();
  let calls = 0;
  const run = async () => {
    calls += 1;
    throw Object.assign(new Error('not found'), { code: 'ENOENT' });
  };
  const res = await findVagrantMachines({ home, run, concurrency: 1 });
  assert.strictEqual(res.cliMissing, true);
  assert.strictEqual(calls, 1, 'stops trying after the first missing command');
  assert.ok(res.machines.every((m) => m.host === '127.0.0.1' && !m.exact));
});

test('Vagrant machines: none when Vagrant was never used', async () => {
  const res = await findVagrantMachines({ home: tempDir('hostdeck-no-vagrant-'), run: async () => '' });
  assert.deepStrictEqual(res.machines, []);
  assert.deepStrictEqual(readMachineIndex(tempDir('hostdeck-no-vagrant-')), []);
  assert.strictEqual(parseVagrantSshConfig(''), null);
});
