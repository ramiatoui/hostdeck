// Runs commands and interactive shells on this computer for a paired phone.
// Commands run as the user who runs Hostdeck, in their home folder, through
// their login shell (PowerShell on Windows), like an SSH server would.
const os = require('os');
const fs = require('fs');
const { spawn } = require('child_process');

let ptyModule; // undefined = not tried yet, null = unavailable
function loadPty() {
  if (ptyModule === undefined) {
    try {
      // eslint-disable-next-line global-require
      ptyModule = require('node-pty');
    } catch (_) {
      ptyModule = null;
    }
  }
  return ptyModule;
}

function hasPty() {
  return Boolean(loadPty());
}

/** The shell to use, as [program, argsForCommand(cmd), argsForInteractive]. */
function shellFor({ platform = process.platform, env = process.env, windowsShell = 'powershell' } = {}) {
  if (platform === 'win32') {
    if (windowsShell === 'cmd') {
      const cmd = env.ComSpec || 'cmd.exe';
      return { file: cmd, command: (c) => ['/d', '/s', '/c', c], interactive: [], name: 'cmd' };
    }
    const ps = 'powershell.exe';
    // UTF-8 output so the phone shows accents and symbols correctly.
    const prelude = '[Console]::OutputEncoding=[Text.Encoding]::UTF8;$OutputEncoding=[Text.Encoding]::UTF8;';
    return {
      file: ps,
      command: (c) => ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', prelude + c],
      interactive: ['-NoLogo'],
      name: 'powershell',
    };
  }
  let sh = env.SHELL;
  if (!sh || !fs.existsSync(sh)) {
    try {
      sh = os.userInfo().shell;
    } catch (_) { /* ignore */ }
  }
  if (!sh || !fs.existsSync(sh)) sh = fs.existsSync('/bin/bash') ? '/bin/bash' : '/bin/sh';
  return { file: sh, command: (c) => ['-lc', c], interactive: ['-l'], name: sh.split('/').pop() };
}

function baseEnv(extra = {}) {
  const env = { ...process.env, ...extra };
  // Variables Electron sets for itself should not leak into the user's shell.
  for (const k of Object.keys(env)) {
    if (/^(ELECTRON_|CHROME_|GOOGLE_API_KEY|ORIGINAL_XDG_CURRENT_DESKTOP)/.test(k)) delete env[k];
  }
  if (process.platform !== 'win32') {
    env.TERM = extra.TERM || 'xterm-256color';
    if (!env.LANG) env.LANG = 'C.UTF-8';
  }
  return env;
}

/**
 * Attach a running process to an SSH channel.
 * @param {import('ssh2').ServerChannel} stream
 * @param {{ command?: string, pty?: {cols:number, rows:number, term?:string}|null, windowsShell?: string }} opts
 * @returns {{ resize(cols:number, rows:number):void, signal(name:string):void }}
 */
function attach(stream, { command = null, pty = null, windowsShell } = {}) {
  const shell = shellFor({ windowsShell });
  const args = command === null ? shell.interactive : shell.command(command);
  const cwd = os.homedir();
  const Pty = pty ? loadPty() : null;
  let finished = false;
  const finish = (code, signal) => {
    if (finished) return;
    finished = true;
    try {
      if (signal) stream.exit(signal.replace(/^SIG/, ''), false, '');
      else stream.exit(typeof code === 'number' ? code : 0);
    } catch (_) { /* channel already gone */ }
    try { stream.end(); } catch (_) { /* ignore */ }
  };

  let term = null;
  if (Pty) {
    try {
      term = Pty.spawn(shell.file, args, {
        name: (pty && pty.term) || 'xterm-256color',
        cols: Math.max(2, (pty && pty.cols) || 80),
        rows: Math.max(2, (pty && pty.rows) || 24),
        cwd,
        env: baseEnv({ TERM: (pty && pty.term) || 'xterm-256color' }),
      });
    } catch (err) {
      try { stream.stderr.write(`Hostdeck could not open a terminal (${err.message}); using a basic shell.\r\n`); } catch (_) { /* ignore */ }
    }
  }
  if (term) {
    term.onData((d) => { try { stream.write(d); } catch (_) { /* ignore */ } });
    term.onExit(({ exitCode, signal }) => finish(exitCode, signal ? os.constants.signals && Object.keys(os.constants.signals).find((k) => os.constants.signals[k] === signal) : null));
    stream.on('data', (d) => { try { term.write(d.toString('utf8')); } catch (_) { /* ignore */ } });
    stream.on('close', () => { if (!finished) { try { term.kill(); } catch (_) { /* ignore */ } } });
    return {
      resize: (cols, rows) => { try { term.resize(Math.max(2, cols), Math.max(2, rows)); } catch (_) { /* ignore */ } },
      signal: (name) => { try { term.kill(process.platform === 'win32' ? undefined : `SIG${name}`); } catch (_) { /* ignore */ } },
    };
  }

  // Without a terminal: plain pipes (commands, or a basic shell when node-pty
  // is not available).
  // On macOS and Linux the command gets its own process group, so closing the
  // channel can stop what it started in the background too.
  const group = process.platform !== 'win32';
  const child = spawn(shell.file, command === null && group ? ['-i'] : args, {
    cwd,
    env: baseEnv(),
    windowsHide: true,
    detached: group,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const kill = (sig = 'SIGTERM') => {
    if (group && child.pid) {
      try { process.kill(-child.pid, sig); return; } catch (_) { /* group gone; fall back */ }
    }
    try { child.kill(sig); } catch (_) { /* ignore */ }
  };
  child.stdout.on('data', (d) => { try { stream.write(d); } catch (_) { /* ignore */ } });
  child.stderr.on('data', (d) => { try { stream.stderr.write(d); } catch (_) { /* ignore */ } });
  stream.on('data', (d) => { if (child.stdin.writable) child.stdin.write(d); });
  stream.on('end', () => { try { child.stdin.end(); } catch (_) { /* ignore */ } });
  stream.on('close', () => {
    try { child.stdin.end(); } catch (_) { /* ignore */ }
    if (finished) return; // like sshd: jobs left on purpose (nohup … &) keep running
    kill('SIGHUP');
    setTimeout(() => kill('SIGTERM'), 300).unref();
  });
  child.on('error', (err) => {
    try { stream.stderr.write(`${err.message}\n`); } catch (_) { /* ignore */ }
    finish(127);
  });
  child.on('close', (code, signal) => finish(code, signal));
  return {
    resize: () => {},
    signal: (name) => kill(`SIG${name}`),
  };
}

module.exports = { attach, shellFor, hasPty };
