// node-pty ships its macOS helper without the executable bit, which makes
// every terminal fail with "posix_spawnp failed". Restore it after install.
const fs = require('fs');
const path = require('path');

const base = path.join(__dirname, '..', 'node_modules', 'node-pty');
for (const dir of ['prebuilds/darwin-arm64', 'prebuilds/darwin-x64', 'build/Release']) {
  const helper = path.join(base, dir, 'spawn-helper');
  try {
    if (fs.existsSync(helper)) fs.chmodSync(helper, 0o755);
  } catch (err) {
    console.warn(`Could not make ${helper} executable: ${err.message}`);
  }
}
