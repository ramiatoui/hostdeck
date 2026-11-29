// Finds Vagrant machines on this computer so they can be added as servers.
//
// Vagrant keeps a list of every machine it manages in
// ~/.vagrant.d/data/machine-index/index (VAGRANT_HOME moves ~/.vagrant.d).
// For each one, `vagrant ssh-config` gives the exact address, port, user and
// key. When the vagrant command is missing or the machine is not running,
// the usual values are used: 127.0.0.1:2222, user vagrant, and the
// machine's own private key (or Vagrant's shared "insecure" key).
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const { parseSshConfig } = require('./sshconfig');

function vagrantHome(env = process.env) {
  return env.VAGRANT_HOME || path.join(os.homedir(), '.vagrant.d');
}

/** Where the vagrant command may be when it is not on PATH (macOS apps get a short PATH). */
function vagrantCandidates(platform = process.platform) {
  if (platform === 'win32') {
    return ['vagrant', 'C:\\Program Files\\Vagrant\\bin\\vagrant.exe', 'C:\\HashiCorp\\Vagrant\\bin\\vagrant.exe'];
  }
  return ['vagrant', '/usr/local/bin/vagrant', '/opt/homebrew/bin/vagrant', '/usr/bin/vagrant', '/opt/vagrant/bin/vagrant'];
}

function runVagrant(args, { cwd, timeout = 40000 } = {}) {
  const tried = [];
  const attempt = (i) => new Promise((resolve, reject) => {
    const bin = vagrantCandidates()[i];
    if (!bin) {
      const err = new Error('The vagrant command was not found.');
      err.code = 'ENOENT';
      reject(err);
      return;
    }
    tried.push(bin);
    execFile(bin, args, { cwd, timeout, windowsHide: true, maxBuffer: 1024 * 1024, env: { ...process.env, VAGRANT_NO_COLOR: '1', VAGRANT_CHECKPOINT_DISABLE: '1' } }, (err, stdout, stderr) => {
      if (err && err.code === 'ENOENT') {
        attempt(i + 1).then(resolve, reject);
        return;
      }
      if (err) {
        const e = new Error(String(stderr || err.message).trim().split('\n').slice(-3).join(' '));
        reject(e);
        return;
      }
      resolve(String(stdout));
    });
  });
  return attempt(0);
}

/** Read Vagrant's machine index. Returns [] when Vagrant was never used. */
function readMachineIndex(home = vagrantHome()) {
  const file = path.join(home, 'data', 'machine-index', 'index');
  let data;
  try {
    data = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (_) {
    return [];
  }
  const machines = data && data.machines ? data.machines : {};
  return Object.entries(machines).map(([id, m]) => ({
    id,
    name: m.name || 'default',
    provider: m.provider || '',
    state: m.state || '',
    project: m.vagrantfile_path || '',
    dataPath: m.local_data_path || (m.vagrantfile_path ? path.join(m.vagrantfile_path, '.vagrant') : ''),
    box: m.extra_data && m.extra_data.box ? m.extra_data.box.name || '' : '',
  })).filter((m) => m.project);
}

/** The key Vagrant uses for a machine, without asking the vagrant command. */
function guessKey(machine, home = vagrantHome()) {
  const candidates = [
    machine.dataPath && path.join(machine.dataPath, 'machines', machine.name, machine.provider, 'private_key'),
    path.join(home, 'insecure_private_keys', 'vagrant.key.ed25519'),
    path.join(home, 'insecure_private_keys', 'vagrant.key.rsa'),
    path.join(home, 'insecure_private_key'),
  ].filter(Boolean);
  return candidates.find((p) => fs.existsSync(p)) || '';
}

/** Parse `vagrant ssh-config` output. */
function parseVagrantSshConfig(text) {
  const hosts = parseSshConfig(text);
  return hosts.length ? hosts[0] : null;
}

function displayName(machine) {
  const project = path.basename(machine.project) || 'vagrant';
  return machine.name && machine.name !== 'default' ? `${project}/${machine.name}` : project;
}

/**
 * Find Vagrant machines. Each result can be imported as a server:
 * { id, name, project, machine, provider, box, state, host, port, username,
 *   keyPath, exact } where `exact` is false when the values are guesses.
 */
async function findVagrantMachines({ home = vagrantHome(), run = runVagrant, concurrency = 3 } = {}) {
  const machines = readMachineIndex(home);
  const results = new Array(machines.length);
  let cliMissing = false;
  let next = 0;
  const worker = async () => {
    while (next < machines.length) {
      const i = next++;
      const m = machines[i];
      const base = {
        id: m.id,
        name: displayName(m),
        project: m.project,
        machine: m.name,
        provider: m.provider,
        box: m.box,
        state: m.state,
      };
      let found = null;
      let error = '';
      if (!cliMissing && fs.existsSync(m.project) && m.state === 'running') {
        try {
          found = parseVagrantSshConfig(await run(['ssh-config', m.name], { cwd: m.project }));
        } catch (err) {
          if (err.code === 'ENOENT') cliMissing = true;
          error = err.message;
        }
      }
      if (found) {
        results[i] = { ...base, host: found.host, port: found.port, username: found.username || 'vagrant', keyPath: found.keyPath && fs.existsSync(found.keyPath) ? found.keyPath : guessKey(m, home), exact: true };
      } else {
        results[i] = { ...base, host: '127.0.0.1', port: 2222, username: 'vagrant', keyPath: guessKey(m, home), exact: false, error };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, machines.length) }, worker));
  return { home, machines: results, cliMissing };
}

module.exports = { findVagrantMachines, readMachineIndex, parseVagrantSshConfig, guessKey, vagrantHome };
