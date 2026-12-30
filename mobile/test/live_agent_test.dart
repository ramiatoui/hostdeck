// Tests the app's SSH code against the real desktop agent. CI starts it with
// `node scripts/phone-harness.js <file>` and sets HOSTDECK_HARNESS=<file>.
import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'dart:typed_data';

import 'package:dartssh2/dartssh2.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:hostdeck/models.dart';
import 'package:hostdeck/ssh/connector.dart';
import 'package:hostdeck/ssh/docker.dart';
import 'package:hostdeck/ssh/health.dart';
import 'package:hostdeck/ssh/pairing.dart';
import 'package:hostdeck/ssh/sudo.dart';
import 'package:hostdeck/store.dart';

class AutoPrompter implements Prompter {
  final asked = <String>[];
  @override
  Future<HostKeyAnswer> hostKey(PromptLabel who, {required String type, required String fingerprint, String? previous}) async {
    asked.add('hostkey ${who.host}:${who.port}');
    return HostKeyAnswer.trust;
  }

  @override
  Future<List<String>?> keyboardInteractive(PromptLabel who, SSHUserInfoRequest request) async => null;
  @override
  Future<String?> passphrase(PromptLabel who, {required bool retry}) async => null;
  @override
  Future<String?> password(PromptLabel who) async => null;
}

Future<({String out, String err, int? code})> run(SSHClient c, String command) async {
  final r = await c.runWithResult(command).timeout(
        const Duration(seconds: 60),
        onTimeout: () => throw TimeoutException('No answer within 60 s to: ${command.length > 300 ? '${command.substring(0, 300)}…' : command}'),
      );
  return (out: utf8.decode(r.stdout), err: utf8.decode(r.stderr), code: r.exitCode);
}

void main() {
  final harnessFile = Platform.environment['HOSTDECK_HARNESS'];
  final skip = harnessFile == null ? 'Set HOSTDECK_HARNESS (see scripts/phone-harness.js)' : null;

  test('pair, then run, terminal, files, health, copy servers and relay', () async {
    final h = jsonDecode(File(harnessFile!).readAsStringSync()) as Map<String, dynamic>;
    final store = AppStore(files: MemoryFileBackend(), secrets: MemorySecretBackend());
    await store.load();
    final prompter = AutoPrompter();
    final connector = Connector(hosts: store, prompter: prompter);
    final key = await store.phoneKey();

    // Pairing: the harness approves automatically.
    final statuses = <String>[];
    final payload = PairPayload.parse(h['link'] as String);
    final computer = await connector.pair(payload, key, 'CI phone', onStatus: statuses.add);
    expect(statuses.any((s) => s.startsWith('Approve “CI phone”')), isTrue, reason: statuses.join(' | '));
    expect(computer.relay, isNotNull);
    expect(computer.relay!.tunnelPort, (h['relay'] as Map)['tunnelPort']);
    expect(computer.deviceId, isNotNull);
    await store.saveComputer(computer);

    // A second pairing with the used code fails cleanly.
    await expectLater(connector.pair(payload, key, 'Again'), throwsA(isA<ConnectError>()));

    // On the local network.
    final lan = await connector.connectComputer(computer, key);
    expect(lan.via, 'lan');
    final r = await run(lan.client, 'echo hello; echo oops 1>&2; exit 3');
    expect(r.out.trim(), 'hello');
    expect(r.err.trim(), 'oops');
    expect(r.code, 3);

    final health = Health.fromAgentJson((await run(lan.client, 'hostdeck:health')).out);
    expect(health.memory, isNotNull);
    expect(health.uptimeSec, greaterThan(0));

    // sudo from Run on the computer (passwordless on CI runners).
    if (Platform.environment['HOSTDECK_DOCKER'] == '1') {
      final s = await run(lan.client, withSudo('sudo whoami', password: false));
      expect(sudoProblem(s.err, s.code), isNull, reason: s.err);
      expect(s.out.trim(), 'root');
    }

    // Docker on the computer (CI starts a container named hostdeck-ci-box).
    if (Platform.environment['HOSTDECK_DOCKER'] == '1') {
      final docker = parseDocker((await run(lan.client, dockerCommand)).out);
      expect(docker.ok, isTrue, reason: docker.message);
      final box = docker.containers.firstWhere((c) => c.name == 'hostdeck-ci-box');
      expect(box.running, isTrue);
      expect(box.project, 'ci');
      expect(box.title, 'box');
      expect(box.usage, isNotNull, reason: 'docker stats is read too');
      expect((await run(lan.client, containerLogsCommand('hostdeck-ci-box'))).out, contains('hostdeck ci box ready'));
      // A shell inside the container, with a pty.
      final inside = await lan.client.execute(containerShellCommand('hostdeck-ci-box'), pty: const SSHPtyConfig(width: 90, height: 24));
      final ibuf = StringBuffer();
      final isub = inside.stdout.listen((d) => ibuf.write(utf8.decode(d, allowMalformed: true)));
      await Future<void>.delayed(const Duration(milliseconds: 800));
      inside.write(Uint8List.fromList(utf8.encode('echo "in-\$(hostname)-\$((40+2))"; stty size; exit\n')));
      await inside.done.timeout(const Duration(seconds: 20));
      await isub.cancel();
      expect(ibuf.toString(), contains('in-hostdeck-ci-box-42'));
      expect(ibuf.toString(), contains('24 90'));
      // Follow the log, then stop: `docker logs -f` ends on the computer.
      final follow = await lan.client.execute(containerFollowCommand('hostdeck-ci-box', lines: 10)).timeout(const Duration(seconds: 30));
      final fbuf = StringBuffer();
      final fsub = follow.stdout.listen((d) => fbuf.write(utf8.decode(d, allowMalformed: true)));
      for (var i = 0; i < 50 && !fbuf.toString().contains('hostdeck ci box ready'); i++) {
        await Future<void>.delayed(const Duration(milliseconds: 100));
      }
      expect(fbuf.toString(), contains('hostdeck ci box ready'));
      follow.close();
      await fsub.cancel().timeout(const Duration(seconds: 10), onTimeout: () => throw TimeoutException('stdout subscription did not cancel'));
      var left = '';
      for (var i = 0; i < 30; i++) {
        await Future<void>.delayed(const Duration(milliseconds: 200));
        left = (await run(lan.client, "pgrep -f 'logs -f --tail 1[0] --timestamps' || true")).out.trim();
        if (left.isEmpty) break;
      }
      expect(left, isEmpty, reason: 'docker logs -f is stopped when the phone stops following');

      // Clear the log (root-owned file: sudo without a password on CI).
      const diag = r'''P=$(docker inspect --format '{{.LogPath}}' hostdeck-ci-box); echo "path $P"; docker version --format 'server {{.Server.Version}}'; sudo ls -la "$(dirname "$P")"; timeout 10 docker logs hostdeck-ci-box >/dev/null 2>&1; echo "plain rc=$?"; timeout 10 docker logs --tail 300 hostdeck-ci-box >/dev/null 2>&1; echo "tail rc=$?"; timeout 10 docker logs --tail 300 --timestamps hostdeck-ci-box >/dev/null 2>&1; echo "tail-ts rc=$?"''';
      // ignore: avoid_print
      print('BEFORE CLEAR\n${(await run(lan.client, diag)).out}');
      final cleared = await run(lan.client, containerClearLogsCommand('hostdeck-ci-box'));
      // ignore: avoid_print
      print('CLEAR OUTPUT ${cleared.out} ${cleared.err} code ${cleared.code}');
      // ignore: avoid_print
      print('AFTER CLEAR\n${(await run(lan.client, diag)).out}');
      expect(clearLogsProblem(cleared.out), isNull, reason: cleared.out + cleared.err);
      expect((await run(lan.client, containerLogsCommand('hostdeck-ci-box'))).out.trim(), isEmpty);

      // Pull: busybox is already current, so nothing changes.
      final pulled = await run(lan.client, containerUpdateCommand(box));
      expect(updateOutcome(pulled.out), 'uptodate', reason: pulled.out + pulled.err);

      // A real Compose service (CI starts project ciapp).
      final again = parseDocker((await run(lan.client, dockerCommand)).out);
      final app = again.containers.firstWhere((c) => c.project == 'ciapp');
      expect(app.isCompose, isTrue);
      expect(app.configFiles.single, endsWith('compose.yml'));
      final up = await run(lan.client, containerUpdateCommand(app));
      expect(up.code, 0, reason: up.out + up.err);
      expect(updateOutcome(up.out), 'uptodate', reason: up.out);
      expect(up.out, contains(r'$ docker compose pull app'));

      final restart = await run(lan.client, containerActionCommand('restart', 'hostdeck-ci-box'));
      expect(restart.code, 0, reason: restart.err);
    }

    // Terminal with a real pty, resized.
    final shell = await lan.client.shell(pty: const SSHPtyConfig(width: 100, height: 30));
    final buf = StringBuffer();
    final sub = shell.stdout.listen((d) => buf.write(utf8.decode(d, allowMalformed: true)));
    await Future<void>.delayed(const Duration(milliseconds: 500));
    shell.resizeTerminal(120, 40);
    await Future<void>.delayed(const Duration(milliseconds: 300));
    shell.write(Uint8List.fromList(utf8.encode('stty size; exit\n')));
    await shell.done.timeout(const Duration(seconds: 15));
    await sub.cancel();
    expect(buf.toString(), contains('40 120'));

    // Files.
    final sftp = await lan.client.sftp();
    final home = await sftp.absolute('.');
    expect(home, h['home']);
    final dir = '$home/hostdeck-phone-test';
    final names = (await sftp.listdir(dir)).map((n) => n.filename).toList();
    expect(names, contains('hello.txt'));
    final f = await sftp.open('$dir/hello.txt');
    expect(utf8.decode(await f.readBytes()), 'Hello from the computer\n');
    await f.close();
    final w = await sftp.open('$dir/from-phone.txt', mode: SftpFileOpenMode.create | SftpFileOpenMode.truncate | SftpFileOpenMode.write);
    await w.writeBytes(Uint8List.fromList(utf8.encode('written by the phone')));
    await w.close();
    expect(File('${h['files']}/from-phone.txt').readAsStringSync(), 'written by the phone');
    // A 2 MB upload arrives intact.
    final big = Uint8List.fromList(List.generate(2 * 1024 * 1024 + 7, (i) => i % 251));
    final wb = await sftp.open('$dir/big.bin', mode: SftpFileOpenMode.create | SftpFileOpenMode.truncate | SftpFileOpenMode.write);
    await wb.write(Stream.fromIterable([big.sublist(0, 1000000), big.sublist(1000000)])).done;
    await wb.close();
    expect(File('${h['files']}/big.bin').readAsBytesSync(), big);
    await sftp.rename('$dir/from-phone.txt', '$dir/renamed.txt');
    await sftp.remove('$dir/renamed.txt');
    await sftp.remove('$dir/big.bin');
    await sftp.mkdir('$dir/sub');
    await sftp.rmdir('$dir/sub');

    // Copy servers (approved by the harness), with secrets and host keys.
    final copied = await runJson(lan.client, 'hostdeck:servers');
    final result = await store.importFromComputer(copied, viaComputerId: computer.id);
    expect(result.added, 3);
    final vagrant = store.servers.firstWhere((s) => s.name == 'webapp');
    expect(vagrant.group, 'Vagrant');
    expect(vagrant.jumpId, computer.id, reason: '127.0.0.1 on the computer is reached through the computer');
    expect((await store.secretsFor(vagrant.id)).keyText, contains('PRIVATE KEY'), reason: 'key file contents are copied');
    final relayServer = store.servers.firstWhere((s) => s.name == 'relay');
    expect((await store.secretsFor(relayServer.id)).password, 'relay-pass');
    expect(store.knownHost(relayServer.host, relayServer.port), isNotNull);
    lan.close();

    // From anywhere: through the relay server only.
    final away = Computer.fromJson(computer.toJson())
      ..lanEnabled = false
      ..addresses = [];
    final statuses2 = <String>[];
    final viaRelay = await connector.connectComputer(away, key, onStatus: statuses2.add);
    expect(viaRelay.via, 'relay');
    expect(statuses2.last, startsWith('Connecting through'));
    expect((await run(viaRelay.client, 'echo through the tunnel')).out.trim(), 'through the tunnel');
    viaRelay.close();

    // A copied server connects with its copied password and trusted key.
    final server = await connector.connectServer(relayServer, secretsFor: store.secretsFor, lookup: store.server, computerLookup: store.computer, phoneKey: store.phoneKey);
    expect((await run(server.client, 'echo server')).out.trim(), 'server');
    expect(server.hops, hasLength(1), reason: 'through the computer');
    server.close();
    expect(prompter.asked, isEmpty, reason: 'host keys came from the computer and the pairing code');

    // The Vagrant machine: through the computer, with its copied key.
    final box = await connector.connectServer(vagrant, secretsFor: store.secretsFor, lookup: store.server, computerLookup: store.computer, phoneKey: store.phoneKey);
    expect((await run(box.client, 'echo inside the vm')).out.trim(), 'inside the vm');
    box.close();

    // Without the computer it cannot be reached; the message says why.
    final stopped = Server.fromJson({...vagrant.toJson(), 'port': 1});
    await expectLater(
      connector.connectServer(stopped, secretsFor: store.secretsFor, lookup: store.server, computerLookup: store.computer, phoneKey: store.phoneKey),
      throwsA(predicate((e) => e is ConnectError && e.message.contains('vagrant up'))),
    );

    // A wrong pinned key is refused.
    final impostor = Computer.fromJson({...computer.toJson(), 'hostKey': 'SHA256:not-the-right-key'});
    await expectLater(connector.connectComputer(impostor, key), throwsA(isA<ConnectError>()));
  }, skip: skip, timeout: const Timeout(Duration(minutes: 3)));
}
