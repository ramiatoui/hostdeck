import 'dart:convert';
import 'dart:io';
import 'dart:typed_data';

import 'package:dartssh2/dartssh2.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:hostdeck/models.dart';
import 'package:hostdeck/ssh/docker.dart';
import 'package:hostdeck/ssh/health.dart';
import 'package:hostdeck/ssh/keys.dart';
import 'package:hostdeck/ssh/pairing.dart';
import 'package:hostdeck/ssh/sudo.dart';
import 'package:hostdeck/store.dart';
import 'package:hostdeck/ui/files_tab.dart' show joinPath, parentOf, baseName;
import 'package:hostdeck/ui/run_tab.dart' show risky, shellQuote;

import 'docker_fixture.dart';

String _link(Map<String, dynamic> j) => 'hostdeck://pair?d=${base64Url.encode(utf8.encode(jsonEncode(j))).replaceAll('=', '')}';

void main() {
  group('pairing link', () {
    final good = {
      'v': 1,
      'id': 'abc',
      'n': 'laptop',
      'os': 'linux',
      'a': ['192.168.1.20', '100.64.1.2'],
      'p': 47022,
      'k': 'SHA256:Q0KyO4sElEwx/ep+KKLoGTkdbt2uSP4WSILn3HUpjU4',
      't': '4KDI5jPydsjT88JebbAHBEpE',
    };

    test('reads what the desktop QR code carries', () {
      final p = PairPayload.parse(_link(good));
      expect(p.name, 'laptop');
      expect(p.addresses, ['192.168.1.20', '100.64.1.2']);
      expect(p.port, 47022);
      expect(p.hostKey, startsWith('SHA256:'));
      expect(p.token, '4KDI5jPydsjT88JebbAHBEpE');
    });

    test('reads the exact link produced by the desktop app', () {
      // Decoded from a real QR code shown by Hostdeck 0.5.0 on Linux.
      const link = 'hostdeck://pair?d=eyJ2IjoxLCJpZCI6ImYyZTRmOWIzYzlmODdhYTUiLCJuIjoidm0iLCJvcyI6ImxpbnV4IiwiYSI6WyIxOTIuMC4yLjIiXSwicCI6NDcwMjIsImsiOiJTSEEyNTY6UTBLeU80c0VsRXd4L2VwK0tLTG9HVGtkYnQydVNQNFdTSUxuM0hVcGpVNCIsInQiOiI0S0RJNWpQeWRzalQ4OEplYmJBSEJFcEUifQ';
      final p = PairPayload.parse(link);
      expect(p.name, 'vm');
      expect(p.addresses, ['192.0.2.2']);
      expect(p.hostKey, 'SHA256:Q0KyO4sElEwx/ep+KKLoGTkdbt2uSP4WSILn3HUpjU4');
    });

    test('rejects other codes with a helpful message', () {
      expect(() => PairPayload.parse('https://example.com'), throwsFormatException);
      expect(() => PairPayload.parse('hostdeck://pair?d=notbase64!!'), throwsFormatException);
      expect(() => PairPayload.parse(_link({...good, 'v': 2})), throwsFormatException);
      expect(() => PairPayload.parse(_link({...good}..remove('k'))), throwsFormatException);
    });
  });

  group('health', () {
    const sample = '12345.67 456.00\n@@hostdeck@@\n0.52 0.31 0.20 1/123 4567\n@@hostdeck@@\n4\n@@hostdeck@@\n'
        'MemTotal:        8000000 kB\nMemFree:          500000 kB\nMemAvailable:    2000000 kB\nSwapTotal: 0 kB\nSwapFree: 0 kB\n'
        '@@hostdeck@@\n/dev/vda1 41152736 33000000 8152736 81% /';

    test('parses the same output as the desktop app', () {
      final h = Health.parse(sample);
      expect(h.uptimeSec, 12345);
      expect(h.load, [0.52, 0.31, 0.20]);
      expect(h.cpus, 4);
      expect(h.memory!.percent, 75);
      expect(h.disk!.percent, 81);
      expect(h.disk!.mount, '/');
    });

    test('unknown systems give empty health', () {
      expect(Health.parse('').isEmpty, isTrue);
      expect(Health.parse('garbage').isEmpty, isTrue);
    });

    test('reads a computer’s JSON health', () {
      final h = Health.fromAgentJson(jsonEncode({
        'uptimeSec': 100,
        'load': null,
        'cpus': 8,
        'memory': {'total': 1000, 'used': 500, 'available': 500, 'percent': 50},
        'disk': {'mount': 'C:\\', 'total': 1000, 'used': 900, 'available': 100, 'percent': 90},
      }));
      expect(h.load, isNull);
      expect(h.memory!.percent, 50);
      expect(h.disk!.mount, 'C:\\');
    });

    test('formats sizes and uptime', () {
      expect(formatBytes(512), '512 B');
      expect(formatBytes(1536), '1.5 KB');
      expect(formatUptime(90061), '1d 1h');
      expect(formatUptime(3700), '1h 1m');
    });
  });

  group('keys', () {
    test('a new phone key is Ed25519 and signs', () {
      final pem = generatePhoneKey();
      expect(pem, contains('BEGIN OPENSSH PRIVATE KEY'));
      final key = parsePrivateKey(pem).single;
      expect(key.name, 'ssh-ed25519');
      final line = publicKeyLine(key);
      expect(line, startsWith('ssh-ed25519 AAAAC3NzaC1lZDI1NTE5'));
      final sig = key.sign(Uint8List.fromList([1, 2, 3]));
      expect(sig.encode().length, greaterThan(64));
    });

    test('encrypted keys ask for their passphrase', () {
      final key = parsePrivateKey(generatePhoneKey()).single as OpenSSHKeyPair;
      final locked = key.toPem(passphrase: 'pass phrase');
      expect(() => parsePrivateKey(locked), throwsA(isA<KeyNeedsPassphrase>()));
      expect(() => parsePrivateKey(locked, 'wrong'), throwsA(isA<KeyNeedsPassphrase>()));
      expect(parsePrivateKey(locked, 'pass phrase').single.name, 'ssh-ed25519');
    });
  });

  group('store', () {
    test('servers copied from a computer keep secrets apart and trust host keys', () async {
      final files = MemoryFileBackend();
      final secrets = MemorySecretBackend();
      final store = AppStore(files: files, secrets: secrets);
      await store.load();
      final r = await store.importFromComputer({
        'servers': [
          {'id': 's1', 'name': 'db', 'group': 'Prod', 'host': '10.0.0.5', 'port': 22, 'username': 'ubuntu', 'auth': 'password', 'password': 's3cret', 'hostKey': {'type': 'ssh-ed25519', 'fingerprint': 'SHA256:abc'}},
          {'id': 's2', 'name': 'web', 'host': 'web.example', 'port': 2222, 'username': 'deploy', 'auth': 'key', 'keyText': '-----BEGIN OPENSSH PRIVATE KEY-----x', 'jumpId': 's1'},
        ],
        'snippets': [
          {'name': 'Disk', 'command': 'df -h'},
        ],
      });
      expect(r.added, 2);
      expect(store.server('s1')!.jumpId, '', reason: 'no computer given');
      expect(files.text, isNot(contains('s3cret')));
      expect(files.text, isNot(contains('PRIVATE KEY')));
      expect((await store.secretsFor('s1')).password, 's3cret');
      expect(store.knownHost('10.0.0.5', 22)!.fingerprint, 'SHA256:abc');
      expect(store.server('s2')!.jumpId, 's1');
      expect(store.snippets.single.command, 'df -h');

      // Reload from disk.
      final again = AppStore(files: files, secrets: secrets);
      await again.load();
      expect(again.servers.map((s) => s.name), ['db', 'web']);
      expect(again.groups(), ['Prod']);

      // Importing again updates instead of duplicating; deleting removes secrets.
      final r2 = await again.importFromComputer({'servers': [{'id': 's1', 'name': 'db2', 'host': '10.0.0.5', 'auth': 'password'}]});
      expect(r2.updated, 1);
      expect(again.servers.length, 2);
      await again.deleteServer('s1');
      expect(secrets.values.containsKey('server.s1'), isFalse);
      expect(again.server('s2')!.jumpId, '');
    });

    test('servers on the computer itself go through the computer', () async {
      final store = AppStore(files: MemoryFileBackend(), secrets: MemorySecretBackend());
      await store.importFromComputer({
        'servers': [
          {'id': 'v1', 'name': 'webapp', 'group': 'Vagrant', 'host': '127.0.0.1', 'port': 2222, 'username': 'vagrant', 'auth': 'key'},
          {'id': 'v2', 'name': 'local', 'host': 'localhost', 'port': 2200, 'username': 'vagrant', 'auth': 'key'},
          {'id': 'n1', 'name': 'nas', 'host': '192.168.1.50', 'auth': 'password'},
          {'id': 'j1', 'name': 'behind', 'host': '127.0.0.1', 'port': 2201, 'auth': 'password', 'jumpId': 'n1'},
        ],
      }, viaComputerId: 'pc');
      expect(store.server('v1')!.jumpId, 'pc');
      expect(store.server('v2')!.jumpId, 'pc');
      expect(store.server('n1')!.jumpId, '');
      expect(store.server('j1')!.jumpId, 'n1', reason: 'an existing jump host is kept');
      expect(isLoopback('127.0.1.1'), isTrue);
      expect(isLoopback('10.0.0.1'), isFalse);
      store.computers.add(Computer(id: 'pc', name: 'laptop', hostKey: 'SHA256:x', addresses: const [], port: 1));
      await store.forgetComputer('pc');
      expect(store.server('v1')!.jumpId, '');
    });

    test('the phone key is created once and kept', () async {
      final store = AppStore(files: MemoryFileBackend(), secrets: MemorySecretBackend());
      final a = await store.phoneKey();
      final b = await store.phoneKey();
      expect(publicKeyLine(a), publicKeyLine(b));
    });

    test('history keeps the newest unique commands first', () async {
      final store = AppStore(files: MemoryFileBackend(), secrets: MemorySecretBackend());
      await store.addHistory('x', 'ls');
      await store.addHistory('x', 'df -h');
      await store.addHistory('x', 'ls');
      expect(store.historyFor('x'), ['ls', 'df -h']);
    });

    test('a computer keeps its relay after info updates', () {
      final c = Computer(id: 'a', name: 'laptop', hostKey: 'SHA256:x', addresses: ['192.168.1.2'], port: 47022);
      c.applyInfo({
        'name': 'laptop',
        'os': 'win32',
        'user': 'rami',
        'lan': {'addresses': ['192.168.1.9'], 'port': 47023, 'enabled': true},
        'relay': {'host': 'web-1.example', 'port': 22, 'username': 'ubuntu', 'hostKey': 'SHA256:r', 'tunnelPort': 34567},
      });
      expect(c.isWindows, isTrue);
      expect(c.addresses, ['192.168.1.9']);
      expect(c.relay!.tunnelPort, 34567);
      final round = Computer.fromJson(jsonDecode(jsonEncode(c.toJson())) as Map<String, dynamic>);
      expect(round.relay!.host, 'web-1.example');
      expect(round.subtitle, 'Windows · rami');
    });
  });

  group('helpers', () {
    test('paths', () {
      expect(joinPath('/', 'etc'), '/etc');
      expect(joinPath('/home/u', 'a.txt'), '/home/u/a.txt');
      expect(parentOf('/home/u'), '/home');
      expect(parentOf('/home'), '/');
      expect(parentOf('/C:/Users'), '/C:');
      expect(baseName('/etc/nginx/nginx.conf'), 'nginx.conf');
    });

    test('risky commands are caught like on the desktop', () {
      expect(risky.hasMatch('rm -rf /'), isTrue);
      expect(risky.hasMatch('sudo reboot'), isTrue);
      expect(risky.hasMatch('rm -rf ./build'), isFalse);
      expect(risky.hasMatch('df -h'), isFalse);
      expect(shellQuote("it's"), "'it'\\''s'");
    });
  });

  group('docker', () {
    test('containers: state, health, compose project, ports and usage', () {
      final r = parseDocker(dockerSample());
      expect(r.ok, isTrue);
      expect(r.mode, 'docker');
      expect(r.containers.map((c) => c.name), ['uptime-kuma', 'nightly-backup', 'shop-api-1', 'shop-cache-1', 'shop-db-1', 'shop-web-1'],
          reason: 'containers without a project first, then by project, running first, then by name');
      final web = r.containers.firstWhere((c) => c.name == 'shop-web-1');
      expect(web.health, 'healthy');
      expect(web.project, 'shop');
      expect(web.title, 'web');
      expect(web.workingDir, '/srv/shop', reason: 'a label value with commas (config_files) does not leak into others');
      expect(web.ports.map((p) => p.label), ['80', '443'], reason: 'IPv4 and IPv6 of one port count once');
      expect(web.usage!.cpu, 0.42);
      expect(web.statusText, 'Up 3 days');
      final db = r.containers.firstWhere((c) => c.name == 'shop-db-1');
      expect(db.health, 'unhealthy');
      expect(db.usage!.memPercent, 81.02);
      expect(db.usage!.memUsed, '3.11GiB');
      expect(db.ports.single.published, isFalse);
      final api = r.containers.firstWhere((c) => c.name == 'shop-api-1');
      expect(api.ports.single.hostIp, '127.0.0.1');
      final backup = r.containers.firstWhere((c) => c.name == 'nightly-backup');
      expect(backup.running, isFalse);
      expect(backup.usage, isNull);
      expect(backup.title, 'nightly-backup');
    });

    test('Docker missing or not allowed', () {
      expect(parseDocker('@@hostdeck-docker@@missing\n').status, 'missing');
      final denied = parseDocker('@@hostdeck-docker@@denied\npermission denied while trying to connect to the Docker daemon socket\n');
      expect(denied.status, 'denied');
      expect(denied.message, contains('docker group'));
      expect(denied.detail, contains('permission denied'));
      final empty = parseDocker('@@hostdeck-docker@@mode sudo -n docker\n@@hostdeck-docker@@stats\n');
      expect(empty.ok, isTrue);
      expect(empty.mode, 'sudo -n docker');
      expect(empty.containers, isEmpty);
    });

    test('ports and commands', () {
      expect(parsePorts('127.0.0.1:8080->80/tcp').single.label, '8080→80');
      expect(parsePorts('[::]:5000->5000/udp').single.proto, 'udp');
      expect(parsePorts('garbage, , 80/tcp').map((p) => p.port), [80]);
      expect(containerShellCommand("it's"), contains("exec -it 'it'\\''s' sh -c"));
      expect(containerLogsCommand('db', lines: 999999), contains('logs --tail 5000 --timestamps '));
      expect(containerActionCommand('restart', 'db'), endsWith("restart 'db'"));
      expect(() => containerActionCommand('rm', 'db'), throwsArgumentError);
      final web = parseDocker(dockerSample()).containers.firstWhere((c) => c.name == 'shop-web-1');
      expect(web.configFiles, ['/srv/shop/compose.yml', '/srv/shop/compose.prod.yml']);
      expect(web.isCompose, isTrue);
      expect(containerLogsCommand('web', lines: 100, since: '1d'), contains("logs --tail 100 --since 24h --timestamps 'web'"));
      expect(containerLogsCommand('web', since: '1h; reboot'), isNot(contains('reboot')));
      expect(clearLogsProblem('@@hostdeck-docker@@cleared\n'), isNull);
      expect(clearLogsProblem('@@hostdeck-docker@@driver journald\n'), contains('journald'));
      expect(updateOutcome('x\n@@hostdeck-docker@@updated\n'), 'updated');
      expect(withoutMarks('a\n@@hostdeck-docker@@updated\nb\n'), 'a\nb\n');
    });

    test('commands are the same as the desktop app\'s', () async {
      final node = await Process.run('node', ['--version']).then((r) => r.exitCode == 0).catchError((_) => false);
      if (!node) return; // node is not installed
      final web = parseDocker(dockerSample()).containers.firstWhere((c) => c.name == 'shop-web-1');
      final kuma = parseDocker(dockerSample()).containers.firstWhere((c) => c.name == 'uptime-kuma');
      final js = '''
const d = require(process.argv[1]);
const web = ${jsonEncode({'name': web.name, 'image': web.image, 'project': web.project, 'service': web.service, 'workingDir': web.workingDir, 'configFiles': web.configFiles})};
const kuma = ${jsonEncode({'name': kuma.name, 'image': kuma.image, 'project': '', 'service': '', 'workingDir': ''})};
console.log(JSON.stringify([
  d.logsCommand("it's", { lines: 300, since: '1d' }),
  d.followCommand('web', { lines: 100, since: '10m' }),
  d.clearLogsCommand("it's"),
  d.updateCommand(web),
  d.updateCommand(kuma),
  d.shellCommand('web'),
]));
''';
      final r = await Process.run('node', ['-e', js, '${Directory.current.path}/../src/main/docker.js']);
      expect(r.exitCode, 0, reason: '${r.stderr}');
      final desktop = (jsonDecode(r.stdout as String) as List).cast<String>();
      expect(containerLogsCommand("it's", lines: 300, since: '1d'), desktop[0]);
      expect(containerFollowCommand('web', lines: 100, since: '10m'), desktop[1]);
      expect(containerClearLogsCommand("it's"), desktop[2]);
      expect(containerUpdateCommand(web), desktop[3]);
      expect(containerUpdateCommand(kuma), desktop[4]);
      expect(containerShellCommand('web'), desktop[5]);
    });
  });

  group('sudo in Run', () {
    test('finds sudo in commands', () {
      expect(usesSudo.hasMatch('sudo apt update'), isTrue);
      expect(usesSudo.hasMatch('cd /srv && sudo systemctl restart nginx'), isTrue);
      expect(usesSudo.hasMatch('echo x | sudo tee /etc/x'), isTrue);
      expect(usesSudo.hasMatch('cat sudoers.txt'), isFalse);
      expect(usesSudo.hasMatch('pseudo run'), isFalse);
    });

    test('the wrapper asks, checks and keeps the input clean', () async {
      final dir = Directory.systemTemp.createTempSync('hd-sudo');
      File('test/fake_sudo.sh').copySync('${dir.path}/sudo');
      await Process.run('chmod', ['+x', '${dir.path}/sudo']);
      final env = {'PATH': '${dir.path}:${Platform.environment['PATH']}', 'FAKE_SUDO_STAMP': '${dir.path}/stamp'};
      Future<({int code, String out, String err})> go(String command, [String? password]) async {
        final p = await Process.start('sh', ['-c', withSudo(command, password: password != null)], environment: env);
        if (password != null) p.stdin.write('$password\n');
        await p.stdin.close();
        final out = p.stdout.transform(utf8.decoder).join();
        final err = p.stderr.transform(utf8.decoder).join();
        return (code: await p.exitCode, out: await out, err: await err);
      }

      var r = await go('sudo whoami');
      expect(sudoProblem(r.err, r.code), SudoProblem.needsPassword);
      expect(withoutSudoMark(r.err), isEmpty);
      r = await go('sudo whoami', 'wrong');
      expect(sudoProblem(r.err, r.code), SudoProblem.needsPassword);
      r = await go('sudo whoami', 'nobody');
      expect(sudoProblem(r.err, r.code), SudoProblem.notAllowed);
      r = await go('sudo whoami; echo left:; cat', 's3cret pass');
      expect(sudoProblem(r.err, r.code), isNull, reason: r.err);
      expect(r.out, 'as root: whoami\nleft:\n', reason: 'the password is not left for the command to read');
      r = await go('sudo apt update; exit 4');
      expect(r.code, 4, reason: 'credentials are cached; the exit code is the command\'s');
      expect(r.out, 'as root: apt update\n');
      expect(sudoProblem('${sudoMark}sudo: not found\n', sudoExitCode), SudoProblem.missing);
      dir.deleteSync(recursive: true);
    }, skip: Platform.isWindows ? 'POSIX shell' : null);
  });
}
