// Docker on a server: containers with their state, health and resource use,
// read with one command. Uses `docker`, or `sudo -n docker` when the user is
// not in the docker group but may run it without a password.
const MARK = '@@hostdeck-docker@@';

// Picks how to run docker, then prints containers and one stats sample.
const DOCKER_COMMAND = [
  'D=""',
  'if command -v docker >/dev/null 2>&1; then',
  '  if docker ps -q >/dev/null 2>&1; then D="docker";',
  '  elif sudo -n docker ps -q >/dev/null 2>&1; then D="sudo -n docker";',
  `  else echo "${MARK}denied"; docker ps -q 2>&1 | head -n 3; fi`,
  `else echo "${MARK}missing"; fi`,
  'if [ -n "$D" ]; then',
  `  echo "${MARK}mode $D"`,
  "  $D ps -a --no-trunc --format '{{json .}}'",
  `  echo "${MARK}stats"`,
  "  $D stats --no-stream --format '{{json .}}' 2>/dev/null",
  'fi',
].join('\n');

/** Quote for a POSIX shell. */
function q(s) {
  return `'${String(s).replace(/'/g, "'\\''")}'`;
}

/** Shell prefix that picks docker or sudo -n docker, then runs `args`. */
function dockerRun(args) {
  return `if docker ps -q >/dev/null 2>&1; then D="docker"; else D="sudo -n docker"; fi; $D ${args}`;
}

function label(labels, key) {
  if (!labels) return '';
  const re = new RegExp(`(?:^|,)${key.replace(/\./g, '\\.')}=([^,]*)`);
  const m = re.exec(labels);
  return m ? m[1] : '';
}

/** "0.0.0.0:8080->80/tcp, :::8080->80/tcp, 5432/tcp" -> published and exposed ports. */
function parsePorts(text) {
  const out = [];
  const seen = new Set();
  for (const part of String(text || '').split(',').map((p) => p.trim()).filter(Boolean)) {
    const m = /^(?:([\d.]+|\[?[:\da-f]*\]?):)?(\d+)(?:-(\d+))?->(\d+)(?:-(\d+))?\/(\w+)$/i.exec(part);
    if (m) {
      const host = m[1] || '';
      const key = `${m[2]}>${m[4]}/${m[6]}`;
      if (seen.has(key)) continue; // same port on IPv4 and IPv6
      seen.add(key);
      out.push({ hostIp: host.replace(/^\[|\]$/g, ''), hostPort: Number(m[2]), port: Number(m[4]), proto: m[6].toLowerCase(), published: true });
      continue;
    }
    const e = /^(\d+)(?:-(\d+))?\/(\w+)$/.exec(part);
    if (e) {
      const key = `-${e[1]}/${e[3]}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ hostIp: '', hostPort: null, port: Number(e[1]), proto: e[3].toLowerCase(), published: false });
    }
  }
  return out;
}

function health(status) {
  const m = /\((healthy|unhealthy|health: starting)\)/i.exec(status || '');
  if (!m) return '';
  return m[1].toLowerCase() === 'health: starting' ? 'starting' : m[1].toLowerCase();
}

function percent(v) {
  const n = parseFloat(String(v || '').replace('%', ''));
  return Number.isFinite(n) ? n : null;
}

/**
 * Parse the output of DOCKER_COMMAND.
 * Returns { status: 'ok'|'missing'|'denied', mode, message, containers[] }.
 */
function parseDocker(output) {
  const text = String(output || '');
  if (text.includes(`${MARK}missing`)) {
    return { status: 'missing', mode: '', message: 'Docker is not installed on this server, or not on the PATH of your SSH user.', containers: [] };
  }
  if (text.includes(`${MARK}denied`)) {
    const detail = text.split(`${MARK}denied`)[1].trim().split('\n')[0] || '';
    return {
      status: 'denied',
      mode: '',
      message: 'Your SSH user may not use Docker. Add it to the docker group (sudo usermod -aG docker $USER, then sign in again), or allow sudo docker without a password.',
      detail,
      containers: [],
    };
  }
  const modeMatch = new RegExp(`${MARK}mode (.*)`).exec(text);
  const [psPart, statsPart = ''] = text.split(`${MARK}stats`);
  const stats = new Map();
  for (const line of statsPart.split('\n')) {
    const t = line.trim();
    if (!t.startsWith('{')) continue;
    try {
      const s = JSON.parse(t);
      const entry = {
        cpu: percent(s.CPUPerc),
        memPercent: percent(s.MemPerc),
        memUsage: s.MemUsage || '',
        netIO: s.NetIO || '',
        blockIO: s.BlockIO || '',
        pids: s.PIDs !== undefined ? Number(s.PIDs) : null,
      };
      if (s.Name) stats.set(s.Name, entry);
      if (s.ID) stats.set(s.ID.slice(0, 12), entry);
    } catch (_) { /* skip */ }
  }
  const containers = [];
  for (const line of psPart.split('\n')) {
    const t = line.trim();
    if (!t.startsWith('{')) continue;
    let c;
    try { c = JSON.parse(t); } catch (_) { continue; }
    const name = String(c.Names || '').split(',')[0];
    const id = String(c.ID || '');
    const state = String(c.State || '').toLowerCase() || (/^up/i.test(c.Status || '') ? 'running' : 'exited');
    containers.push({
      id,
      shortId: id.slice(0, 12),
      name,
      image: c.Image || '',
      command: c.Command || '',
      state,
      status: c.Status || '',
      health: health(c.Status),
      runningFor: c.RunningFor || '',
      ports: parsePorts(c.Ports),
      networks: String(c.Networks || '').split(',').filter(Boolean),
      project: label(c.Labels, 'com.docker.compose.project'),
      service: label(c.Labels, 'com.docker.compose.service'),
      workingDir: label(c.Labels, 'com.docker.compose.project.working_dir'),
      usage: stats.get(name) || stats.get(id.slice(0, 12)) || null,
    });
  }
  containers.sort((a, b) => {
    const order = (c) => (c.state === 'running' ? 0 : c.state === 'restarting' ? 1 : 2);
    return a.project.localeCompare(b.project) || order(a) - order(b) || a.name.localeCompare(b.name);
  });
  return { status: 'ok', mode: modeMatch ? modeMatch[1].trim() : 'docker', message: '', containers };
}

const ACTIONS = { start: 'start', stop: 'stop', restart: 'restart' };

function actionCommand(action, container) {
  if (!ACTIONS[action]) throw new Error(`Unknown action ${action}`);
  return dockerRun(`${ACTIONS[action]} ${q(container)}`);
}

function logsCommand(container, lines = 300) {
  const n = Math.max(10, Math.min(5000, Number(lines) || 300));
  return dockerRun(`logs --tail ${n} --timestamps ${q(container)} 2>&1`);
}

/** Interactive shell inside a container: bash when it has one, else sh. */
function shellCommand(container) {
  return dockerRun(`exec -it ${q(container)} sh -c 'if command -v bash >/dev/null 2>&1; then exec bash; else exec sh; fi'`);
}

module.exports = { DOCKER_COMMAND, parseDocker, parsePorts, actionCommand, logsCommand, shellCommand, dockerRun };
