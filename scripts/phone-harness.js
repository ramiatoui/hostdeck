// Runs the desktop phone agent (without Electron) for the Android app's live
// tests: pairing is approved automatically and a local test SSH server acts
// as the relay. Writes what the tests need to the JSON file given as the
// first argument, then keeps running until it is stopped.
//
//   node scripts/phone-harness.js /tmp/harness.json
const fs = require('fs');
const os = require('os');
const path = require('path');
const { PhoneAgent } = require('../src/main/agent');
const { SshManager } = require('../src/main/ssh');
const { makeStore, tempDir, generateKeys } = require('../test/helpers/env');
const { startServer } = require('../test/helpers/fake-server');

(async () => {
  const out = process.argv[2];
  if (!out) throw new Error('Usage: node scripts/phone-harness.js <output.json>');

  // Files the phone can browse.
  const files = path.join(os.homedir(), 'hostdeck-phone-test');
  fs.mkdirSync(files, { recursive: true });
  fs.writeFileSync(path.join(files, 'hello.txt'), 'Hello from the computer\n');

  // A server of "the user's" that the computer tunnels through.
  const relayRoot = tempDir('hostdeck-harness-relay-');
  const relay = await startServer({ root: relayRoot, user: { username: 'ubuntu', password: 'relay-pass', authorizedKeys: true } });

  // A "Vagrant machine": only reachable from this computer, key login only.
  const vmKey = generateKeys();
  const vmRoot = tempDir('hostdeck-harness-vm-');
  const vm = await startServer({ root: vmRoot, user: { username: 'vagrant', publicKey: vmKey.public } });
  const vmKeyPath = path.join(vmRoot, 'private_key');
  fs.writeFileSync(vmKeyPath, vmKey.private, { mode: 0o600 });

  const { store } = makeStore();
  const ssh = new SshManager({ store, prompt: async (kind) => (kind === 'hostkey' ? 'trust' : null) });
  const agent = new PhoneAgent({ store, ssh, approve: async (kind, info) => { console.log('approve', kind, JSON.stringify(info)); return true; }, appVersion: 'harness' });
  agent.on('device', (e) => console.log('device', JSON.stringify(e)));

  await store.upsertServer({ name: 'relay', group: 'CI', host: '127.0.0.1', port: relay.port, username: 'ubuntu', auth: 'password', password: 'relay-pass' });
  await store.upsertServer({ name: 'web-1', group: 'Scaleway', host: '127.0.0.1', port: relay.port, username: 'ubuntu', auth: 'password', password: 'relay-pass' });
  await store.upsertServer({ name: 'webapp', group: 'Vagrant', host: '127.0.0.1', port: vm.port, username: 'vagrant', auth: 'key', keyPath: vmKeyPath });
  const relayServer = store.listServers().find((s) => s.name === 'relay');

  store.data.agent = { enabled: true, lan: true, port: Number(process.env.HARNESS_PORT || 47022) };
  await agent.start();
  await agent.setRelay(relayServer.id);
  const st = agent.status();
  if (!st.relay || st.relay.state !== 'online') throw new Error(`Relay did not start: ${JSON.stringify(st.relay)}`);

  // Long pairing window for the test run.
  const pairing = await agent.startPairing();
  agent.pairing.expiresAt = Date.now() + 60 * 60 * 1000;
  clearTimeout(agent.pairingTimer);
  // The QR code carries the computer's network addresses; the test runs on
  // the same machine, so make sure loopback is tried too.
  const payload = { ...pairing.payload, a: ['127.0.0.1', ...pairing.payload.a] };
  const link = `hostdeck://pair?d=${Buffer.from(JSON.stringify(payload)).toString('base64url')}`;

  fs.writeFileSync(out, JSON.stringify({
    link,
    files,
    home: os.homedir(),
    relay: { host: '127.0.0.1', port: relay.port, username: 'ubuntu', password: 'relay-pass', tunnelPort: st.relay.port },
    vagrant: { port: vm.port },
  }, null, 2));
  console.log('harness ready', out);

  const stop = async () => {
    await agent.stop();
    await relay.close();
    await vm.close();
    process.exit(0);
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
