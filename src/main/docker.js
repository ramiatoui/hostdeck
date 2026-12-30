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

/** Compose config files: one label whose value is a comma-separated list. */
function configFiles(labels) {
  const m = /(?:^|,)com\.docker\.compose\.project\.config_files=(.*?)(?=,[\w.-]+=|$)/.exec(labels || '');
  return m ? m[1].split(',').map((f) => f.trim()).filter(Boolean) : [];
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
      configFiles: configFiles(c.Labels),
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

function logArgs(opts) {
  const o = typeof opts === 'object' && opts ? opts : { lines: opts };
  const n = Math.max(10, Math.min(5000, Number(o.lines) || 300));
  const since = /^\d{1,4}[smhd]$/.test(String(o.since || '')) ? ` --since ${String(o.since).replace(/(\d+)d$/, (_m, d) => `${d * 24}h`)}` : '';
  return `--tail ${n}${since} --timestamps`;
}

/** The last lines of a container's log; opts: { lines, since: '10m'|'1h'|'1d'|'' }. */
function logsCommand(container, opts = 300) {
  return dockerRun(`logs ${logArgs(opts)} ${q(container)} 2>&1`);
}

const PICK = 'if docker ps -q >/dev/null 2>&1; then D="docker"; else D="sudo -n docker"; fi';

/**
 * Like logsCommand, then keeps printing new lines until stopped. Without a
 * terminal, closing the channel would only stop `docker logs -f` when it
 * next writes, so a watcher ends it as soon as the input closes.
 */
function followCommand(container, opts = 300) {
  return [
    PICK,
    'exec 3<&0',
    `$D logs -f ${logArgs(opts)} ${q(container)} 2>&1 &`,
    'P=$!',
    '( cat <&3 >/dev/null 2>&1; kill $P 2>/dev/null ) >/dev/null 2>&1 &',
    'wait $P',
  ].join('\n');
}

/**
 * Empty a container's log. Docker has no command for it: the json-file log
 * is truncated (and rotated files removed) as the user, with sudo -n, or
 * through a throwaway busybox container, which the docker group may run as
 * root anyway. Docker reads a log emptied under a running container wrongly
 * (`docker logs --tail` comes back empty or hangs) until it restarts, so a
 * running container is stopped first and started again after.
 * Prints MARK cleared | driver <name> | failed.
 */
function clearLogsCommand(container) {
  const c = q(container);
  return [
    PICK,
    `T=$($D inspect --format '{{.HostConfig.LogConfig.Type}}' ${c}) || exit 1`,
    `if [ "$T" != "json-file" ]; then echo "${MARK}driver $T"; exit 3; fi`,
    `P=$($D inspect --format '{{.LogPath}}' ${c})`,
    `[ -n "$P" ] || { echo "${MARK}driver none"; exit 3; }`,
    `R=$($D inspect --format '{{.State.Running}}' ${c})`,
    `if [ "$R" = true ]; then $D stop ${c} >/dev/null || exit 1; fi`,
    'OK=0',
    'if { : > "$P" && rm -f "$P".*; } 2>/dev/null; then OK=1',
    `elif sudo -n sh -c ': > "$1" && rm -f "$1".*' sh "$P" 2>/dev/null; then OK=1`,
    `elif $D run --rm --network none -v "$(dirname "$P")":/hostdeck-logs busybox:latest sh -c ': > "/hostdeck-logs/$1" && rm -f "/hostdeck-logs/$1".*' sh "$(basename "$P")" >/dev/null 2>&1; then OK=1; fi`,
    `if [ "$R" = true ]; then $D start ${c} >/dev/null || echo "${MARK}notstarted"; fi`,
    `if [ $OK = 1 ]; then echo "${MARK}cleared"; exit 0; fi`,
    `echo "${MARK}failed"; exit 4`,
  ].join('\n');
}

function parseClearLogs(output) {
  const text = String(output || '');
  if (text.includes(`${MARK}notstarted`)) return { ok: false, message: 'The log was handled, but the container did not start again. Start it from the list.' };
  if (text.includes(`${MARK}cleared`)) return { ok: true, message: 'Logs cleared.' };
  const d = new RegExp(`${MARK}driver (.*)`).exec(text);
  if (d) return { ok: false, message: `This container logs to "${d[1].trim()}", not to a file Docker keeps, so Hostdeck cannot clear it. Logs sent elsewhere are cleared there.` };
  return { ok: false, message: 'Could not clear the log: it needs root on the server, and neither sudo without a password nor a busybox container was available.' };
}

/**
 * Pull the container's image and, for Compose services, recreate the
 * service when the image changed (only that service: --no-deps). Plain
 * `docker run` containers are not recreated: their settings are not known.
 * Prints MARK uptodate | updated | pulled | nocompose. Output streams.
 */
function updateCommand(c) {
  const name = q(c.name || c.id);
  const compose = Boolean(c.project && c.service && c.workingDir);
  const lines = [
    PICK,
    `OLD=$($D inspect --format '{{.Image}}' ${name}) || exit 1`,
    `IMG=$($D inspect --format '{{.Config.Image}}' ${name})`,
  ];
  if (compose) {
    const files = (c.configFiles || []).map((f) => `-f ${q(f)}`).join(' ');
    const args = `-p ${q(c.project)}${files ? ` ${files}` : ''}`;
    lines.push(
      'if $D compose version >/dev/null 2>&1; then C="$D compose"',
      'elif command -v docker-compose >/dev/null 2>&1; then case "$D" in sudo*) C="sudo -n docker-compose";; *) C="docker-compose";; esac',
      `else echo "${MARK}nocompose"; exit 3; fi`,
      `cd ${q(c.workingDir)} || exit 1`,
      `echo ${q(`$ docker compose pull ${c.service}`)}`,
      `$C ${args} pull ${q(c.service)} 2>&1 || exit $?`,
      'NEW=$($D image inspect --format \'{{.Id}}\' "$IMG" 2>/dev/null)',
      `if [ "$OLD" = "$NEW" ]; then echo "${MARK}uptodate"; exit 0; fi`,
      `echo ${q(`$ docker compose up -d --no-deps ${c.service}`)}`,
      `$C ${args} up -d --no-deps ${q(c.service)} 2>&1 || exit $?`,
      `echo "${MARK}updated"`,
    );
  } else {
    lines.push(
      'echo "$ docker pull $IMG"',
      '$D pull "$IMG" 2>&1 || exit $?',
      'NEW=$($D image inspect --format \'{{.Id}}\' "$IMG" 2>/dev/null)',
      `if [ "$OLD" = "$NEW" ]; then echo "${MARK}uptodate"; exit 0; fi`,
      `echo "${MARK}pulled"`,
    );
  }
  return lines.join('\n');
}

/** The outcome marker of updateCommand's output, or ''. */
function updateOutcome(output) {
  const m = new RegExp(`${MARK}(uptodate|updated|pulled|nocompose)`).exec(String(output || ''));
  return m ? m[1] : '';
}

/** Output without Hostdeck's marker lines. */
function withoutMarks(text) {
  return String(text || '').replace(new RegExp(`${MARK}[^\n]*\n?`, 'g'), '');
}

/** Interactive shell inside a container: bash when it has one, else sh. */
function shellCommand(container) {
  return dockerRun(`exec -it ${q(container)} sh -c 'if command -v bash >/dev/null 2>&1; then exec bash; else exec sh; fi'`);
}

module.exports = {
  DOCKER_COMMAND, MARK, parseDocker, parsePorts, actionCommand, logsCommand, followCommand, clearLogsCommand, parseClearLogs,
  updateCommand, updateOutcome, withoutMarks, shellCommand, dockerRun,
};
