// SFTP for paired phones, served from this computer's own disk with the
// rights of the user running Hostdeck. Paths use forward slashes like any
// SSH server; on Windows drives appear as /C:/, /D:/ and so on (the same
// layout as Microsoft's OpenSSH server), and "/" lists the drives.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { utils: { sftp: { STATUS_CODE, OPEN_MODE } } } = require('ssh2');

const posix = path.posix;
const READDIR_BATCH = 100;
const MAX_HANDLES = 256;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

class PathMapper {
  constructor({ platform = process.platform, home = os.homedir() } = {}) {
    this.windows = platform === 'win32';
    this.home = home;
  }

  /** Local path to the SFTP (virtual) path. */
  toRemote(local) {
    if (!this.windows) return local;
    const p = local.replace(/\\/g, '/');
    const m = p.match(/^([A-Za-z]):\/?(.*)$/);
    if (!m) return `/${p}`;
    return m[2] ? `/${m[1].toUpperCase()}:/${m[2].replace(/\/+$/, '')}` : `/${m[1].toUpperCase()}:`;
  }

  /** Resolve a path from the client (relative paths start in the home folder). */
  normalize(remote) {
    let p = String(remote || '').replace(/\\/g, '/');
    if (this.windows && /^[A-Za-z]:/.test(p)) p = `/${p}`;
    if (!p || p === '.' || !p.startsWith('/')) p = posix.join(this.toRemote(this.home), p || '.');
    p = posix.normalize(p);
    if (p.length > 1) p = p.replace(/\/+$/, '');
    if (this.windows) {
      const m = p.match(/^\/([A-Za-z]):(\/.*)?$/);
      if (m) p = `/${m[1].toUpperCase()}:${m[2] && m[2] !== '/' ? m[2] : ''}`;
    }
    return p || '/';
  }

  /** Virtual path to a local path. Returns null for the Windows drive list ("/"). */
  toLocal(remote) {
    const p = this.normalize(remote);
    if (!this.windows) return p;
    if (p === '/') return null;
    const m = p.match(/^\/([A-Za-z]):(\/.*)?$/);
    if (!m) return undefined; // something like /etc on Windows: does not exist
    return `${m[1]}:\\${(m[2] || '').replace(/^\//, '').replace(/\//g, '\\')}`;
  }

  drives() {
    const out = [];
    for (let c = 65; c <= 90; c += 1) {
      const d = `${String.fromCharCode(c)}:\\`;
      try {
        fs.statSync(d);
        out.push(String.fromCharCode(c));
      } catch (_) { /* not present */ }
    }
    return out;
  }
}

function attrsOf(st) {
  return {
    mode: st.mode,
    uid: st.uid || 0,
    gid: st.gid || 0,
    size: st.size,
    atime: Math.floor(st.atimeMs / 1000),
    mtime: Math.floor(st.mtimeMs / 1000),
  };
}

const DIR_ATTRS = { mode: 0o40755, uid: 0, gid: 0, size: 0, atime: 0, mtime: 0 };

function permString(mode) {
  const type = (mode & 0o170000) === 0o40000 ? 'd' : (mode & 0o170000) === 0o120000 ? 'l' : '-';
  const bits = 'rwxrwxrwx';
  let s = '';
  for (let i = 0; i < 9; i += 1) s += mode & (1 << (8 - i)) ? bits[i] : '-';
  return type + s;
}

function longname(name, attrs) {
  const d = new Date(attrs.mtime * 1000);
  const date = `${MONTHS[d.getMonth()]} ${String(d.getDate()).padStart(2, ' ')} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  return `${permString(attrs.mode)} 1 ${attrs.uid} ${attrs.gid} ${String(attrs.size).padStart(8, ' ')} ${date} ${name}`;
}

function statusFor(err) {
  if (!err) return STATUS_CODE.FAILURE;
  if (err.code === 'ENOENT' || err.code === 'ENOTDIR') return STATUS_CODE.NO_SUCH_FILE;
  if (err.code === 'EACCES' || err.code === 'EPERM') return STATUS_CODE.PERMISSION_DENIED;
  return STATUS_CODE.FAILURE;
}

function openFlags(flags) {
  const r = flags & OPEN_MODE.READ;
  const w = flags & OPEN_MODE.WRITE;
  let f = 0;
  if (r && w) f = fs.constants.O_RDWR;
  else if (w) f = fs.constants.O_WRONLY;
  else f = fs.constants.O_RDONLY;
  if (flags & OPEN_MODE.APPEND) f |= fs.constants.O_APPEND;
  if (flags & OPEN_MODE.CREAT) f |= fs.constants.O_CREAT;
  if (flags & OPEN_MODE.TRUNC) f |= fs.constants.O_TRUNC;
  if (flags & OPEN_MODE.EXCL) f |= fs.constants.O_EXCL;
  return f;
}

/**
 * Serve SFTP requests on an accepted ssh2 SFTP stream.
 * @param {import('ssh2').SFTPWrapper} sftp
 * @param {{ platform?: string, home?: string }} [opts]
 */
function serveSftp(sftp, opts = {}) {
  const map = new PathMapper(opts);
  const handles = new Map(); // id -> { kind: 'file', fd, path } | { kind: 'dir', entries, path }
  let nextHandle = 1;

  const newHandle = (value) => {
    if (handles.size >= MAX_HANDLES) return null;
    const id = nextHandle++;
    handles.set(id, value);
    const buf = Buffer.alloc(4);
    buf.writeUInt32BE(id, 0);
    return buf;
  };
  const getHandle = (buf) => (buf && buf.length === 4 ? handles.get(buf.readUInt32BE(0)) : undefined);
  const ok = (reqid) => sftp.status(reqid, STATUS_CODE.OK);
  const fail = (reqid, err) => sftp.status(reqid, statusFor(err), err && err.message ? err.message : undefined);
  const local = (p) => {
    const l = map.toLocal(p);
    if (l === undefined) {
      const e = new Error('No such file');
      e.code = 'ENOENT';
      throw e;
    }
    return l;
  };

  sftp.on('REALPATH', (reqid, p) => {
    const v = map.normalize(p);
    sftp.name(reqid, [{ filename: v, longname: v, attrs: {} }]);
  });

  const statHandler = (useLstat) => (reqid, p) => {
    try {
      const l = local(p);
      if (l === null) return sftp.attrs(reqid, DIR_ATTRS);
      sftp.attrs(reqid, attrsOf(useLstat ? fs.lstatSync(l) : fs.statSync(l)));
    } catch (err) { fail(reqid, err); }
  };
  sftp.on('STAT', statHandler(false));
  sftp.on('LSTAT', statHandler(true));

  sftp.on('OPENDIR', (reqid, p) => {
    try {
      const l = local(p);
      let entries;
      if (l === null) {
        entries = map.drives().map((d) => ({ filename: `${d}:`, attrs: DIR_ATTRS }));
      } else {
        if (!fs.statSync(l).isDirectory()) {
          const e = new Error('Not a directory');
          e.code = 'ENOTDIR';
          throw e;
        }
        entries = [];
        for (const name of fs.readdirSync(l)) {
          try {
            entries.push({ filename: name, attrs: attrsOf(fs.lstatSync(path.join(l, name))) });
          } catch (_) { /* vanished or unreadable: skip */ }
        }
      }
      const h = newHandle({ kind: 'dir', entries, path: l });
      if (!h) return sftp.status(reqid, STATUS_CODE.FAILURE, 'Too many open handles');
      sftp.handle(reqid, h);
    } catch (err) { fail(reqid, err); }
  });

  sftp.on('READDIR', (reqid, handle) => {
    const h = getHandle(handle);
    if (!h || h.kind !== 'dir') return sftp.status(reqid, STATUS_CODE.FAILURE, 'Bad handle');
    if (!h.entries.length) return sftp.status(reqid, STATUS_CODE.EOF);
    const batch = h.entries.splice(0, READDIR_BATCH);
    sftp.name(reqid, batch.map((e) => ({ filename: e.filename, longname: longname(e.filename, e.attrs), attrs: e.attrs })));
  });

  sftp.on('OPEN', (reqid, p, flags, attrs) => {
    try {
      const l = local(p);
      if (l === null) throw Object.assign(new Error('Is a directory'), { code: 'EISDIR' });
      const mode = attrs && typeof attrs.mode === 'number' ? attrs.mode & 0o7777 : 0o644;
      const fd = fs.openSync(l, openFlags(flags), mode);
      const h = newHandle({ kind: 'file', fd, path: l });
      if (!h) {
        fs.closeSync(fd);
        return sftp.status(reqid, STATUS_CODE.FAILURE, 'Too many open handles');
      }
      sftp.handle(reqid, h);
    } catch (err) { fail(reqid, err); }
  });

  sftp.on('READ', (reqid, handle, offset, length) => {
    const h = getHandle(handle);
    if (!h || h.kind !== 'file') return sftp.status(reqid, STATUS_CODE.FAILURE, 'Bad handle');
    const buf = Buffer.alloc(Math.min(length, 256 * 1024));
    fs.read(h.fd, buf, 0, buf.length, offset, (err, n) => {
      if (err) return fail(reqid, err);
      if (n === 0) return sftp.status(reqid, STATUS_CODE.EOF);
      sftp.data(reqid, buf.subarray(0, n));
    });
  });

  sftp.on('WRITE', (reqid, handle, offset, data) => {
    const h = getHandle(handle);
    if (!h || h.kind !== 'file') return sftp.status(reqid, STATUS_CODE.FAILURE, 'Bad handle');
    fs.write(h.fd, data, 0, data.length, offset, (err) => (err ? fail(reqid, err) : ok(reqid)));
  });

  sftp.on('FSTAT', (reqid, handle) => {
    const h = getHandle(handle);
    if (!h) return sftp.status(reqid, STATUS_CODE.FAILURE, 'Bad handle');
    try {
      sftp.attrs(reqid, h.kind === 'file' ? attrsOf(fs.fstatSync(h.fd)) : (h.path ? attrsOf(fs.statSync(h.path)) : DIR_ATTRS));
    } catch (err) { fail(reqid, err); }
  });

  const applyAttrs = (l, attrs, fd) => {
    if (!attrs) return;
    if (typeof attrs.mode === 'number' && process.platform !== 'win32') {
      if (fd !== undefined) fs.fchmodSync(fd, attrs.mode & 0o7777);
      else fs.chmodSync(l, attrs.mode & 0o7777);
    }
    if (typeof attrs.size === 'number') {
      if (fd !== undefined) fs.ftruncateSync(fd, attrs.size);
      else fs.truncateSync(l, attrs.size);
    }
    if (typeof attrs.mtime === 'number') {
      const atime = typeof attrs.atime === 'number' ? attrs.atime : attrs.mtime;
      if (fd !== undefined) fs.futimesSync(fd, atime, attrs.mtime);
      else fs.utimesSync(l, atime, attrs.mtime);
    }
  };

  sftp.on('FSETSTAT', (reqid, handle, attrs) => {
    const h = getHandle(handle);
    if (!h || h.kind !== 'file') return sftp.status(reqid, STATUS_CODE.FAILURE, 'Bad handle');
    try { applyAttrs(h.path, attrs, h.fd); ok(reqid); } catch (err) { fail(reqid, err); }
  });

  sftp.on('SETSTAT', (reqid, p, attrs) => {
    try {
      const l = local(p);
      if (l === null) return ok(reqid);
      applyAttrs(l, attrs);
      ok(reqid);
    } catch (err) { fail(reqid, err); }
  });

  sftp.on('CLOSE', (reqid, handle) => {
    const h = getHandle(handle);
    if (!h) return sftp.status(reqid, STATUS_CODE.FAILURE, 'Bad handle');
    handles.delete(handle.readUInt32BE(0));
    if (h.kind === 'file') {
      fs.close(h.fd, (err) => (err ? fail(reqid, err) : ok(reqid)));
    } else {
      ok(reqid);
    }
  });

  const simple = (fn) => (reqid, ...args) => {
    try {
      fn(...args);
      ok(reqid);
    } catch (err) { fail(reqid, err); }
  };
  sftp.on('MKDIR', simple((p, attrs) => fs.mkdirSync(local(p), { mode: attrs && attrs.mode ? attrs.mode & 0o7777 : 0o755 })));
  sftp.on('RMDIR', simple((p) => fs.rmdirSync(local(p))));
  sftp.on('REMOVE', simple((p) => fs.unlinkSync(local(p))));
  sftp.on('RENAME', simple((a, b) => {
    const to = local(b);
    // SFTP v3 rename never replaces an existing file (same as OpenSSH).
    if (fs.existsSync(to)) throw Object.assign(new Error('A file with that name already exists'), { code: 'EEXIST' });
    fs.renameSync(local(a), to);
  }));
  sftp.on('READLINK', (reqid, p) => {
    try {
      const target = fs.readlinkSync(local(p));
      sftp.name(reqid, [{ filename: map.windows ? map.toRemote(target) : target, longname: target, attrs: {} }]);
    } catch (err) { fail(reqid, err); }
  });
  sftp.on('SYMLINK', simple((linkPath, target) => fs.symlinkSync(map.windows ? local(target) : target, local(linkPath))));

  sftp.on('close', () => {
    for (const h of handles.values()) {
      if (h.kind === 'file') {
        try { fs.closeSync(h.fd); } catch (_) { /* ignore */ }
      }
    }
    handles.clear();
  });
}

module.exports = { serveSftp, PathMapper };
