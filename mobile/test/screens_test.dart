// Renders the main screens with real fonts so CI can produce screenshots
// (flutter test --update-goldens test/screens_test.dart).
import 'dart:io';

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:hostdeck/main.dart';
import 'package:hostdeck/models.dart';
import 'package:hostdeck/sessions.dart';
import 'package:hostdeck/ssh/connector.dart';
import 'package:hostdeck/ssh/docker.dart';
import 'package:hostdeck/ssh/health.dart';
import 'package:hostdeck/store.dart';
import 'package:hostdeck/ui/pair_screen.dart';
import 'package:hostdeck/ui/prompts.dart';
import 'package:hostdeck/ui/run_tab.dart';
import 'package:hostdeck/ui/scope.dart';
import 'package:hostdeck/ui/server_form.dart';
import 'package:hostdeck/ui/target_screen.dart';
import 'package:hostdeck/ui/terminal_tab.dart';
import 'package:xterm/xterm.dart';
import 'package:hostdeck/ui/theme.dart';

import 'docker_fixture.dart';

Future<void> _loadFonts() async {
  Future<void> family(String name, List<String> files) async {
    final loader = FontLoader(name);
    for (final f in files) {
      loader.addFont(rootBundle.load('assets/fonts/$f'));
    }
    await loader.load();
  }

  await family('IBMPlexSans', ['IBMPlexSans-Regular.ttf', 'IBMPlexSans-Medium.ttf', 'IBMPlexSans-SemiBold.ttf']);
  await family('IBMPlexMono', ['IBMPlexMono-Regular.ttf', 'IBMPlexMono-Medium.ttf', 'IBMPlexMono-SemiBold.ttf']);
  final root = Platform.environment['FLUTTER_ROOT'];
  if (root != null) {
    final icons = File('$root/bin/cache/artifacts/material_fonts/MaterialIcons-Regular.otf');
    if (icons.existsSync()) {
      final bytes = icons.readAsBytesSync();
      final loader = FontLoader('MaterialIcons')..addFont(Future.value(ByteData.view(bytes.buffer)));
      await loader.load();
    }
  }
}

Future<AppStore> _store({bool empty = false}) async {
  final store = AppStore(files: MemoryFileBackend(), secrets: MemorySecretBackend());
  await store.load();
  if (empty) return store;
  store.computers.add(Computer(
    id: 'c1',
    name: 'rami-thinkpad',
    os: 'linux',
    user: 'rami',
    hostKey: 'SHA256:x',
    addresses: ['192.168.1.20'],
    port: 47022,
    relay: const Relay(host: 'web-1.example.com', port: 22, username: 'ubuntu', tunnelPort: 41022),
  ));
  store.servers.addAll([
    Server(id: 's1', name: 'web-1', group: 'Scaleway', host: '51.15.20.10', username: 'ubuntu', startDir: '/srv/shop'),
    Server(id: 's2', name: 'db-1', group: 'Scaleway', host: '10.0.0.5', username: 'ubuntu', jumpId: 's1'),
    Server(id: 's3', name: 'api-prod', group: 'AWS', host: 'ec2-3-120-44-1.eu-central-1.compute.amazonaws.com', username: 'ec2-user', auth: AuthType.key),
    Server(id: 's4', name: 'home-nas', host: '192.168.1.50', port: 2222, username: 'admin'),
  ]);
  return store;
}

Widget _app(AppStore store, {Widget? home}) {
  final key = GlobalKey<NavigatorState>();
  final sessions = Sessions(store, Connector(hosts: store, prompter: DialogPrompter(key)));
  if (home == null) return HostdeckApp(store: store, sessions: sessions, navigatorKey: key, themeMode: ThemeMode.dark);
  return AppScope(
    store: store,
    sessions: sessions,
    child: MaterialApp(debugShowCheckedModeBanner: false, theme: buildTheme(Brightness.dark), home: home),
  );
}

void main() {
  setUpAll(_loadFonts);

  Future<void> phone(WidgetTester tester) async {
    tester.view.physicalSize = const Size(1080, 2340);
    tester.view.devicePixelRatio = 2.625;
    addTearDown(tester.view.reset);
  }

  testWidgets('home', (tester) async {
    await phone(tester);
    await tester.pumpWidget(_app(await _store()));
    await tester.pumpAndSettle();
    expect(find.text('rami-thinkpad'), findsOneWidget);
    expect(find.text('Scaleway'), findsOneWidget);
    await expectLater(find.byType(MaterialApp), matchesGoldenFile('goldens/home.png'));
  });

  testWidgets('home, empty', (tester) async {
    await phone(tester);
    await tester.pumpWidget(_app(await _store(empty: true)));
    await tester.pumpAndSettle();
    expect(find.text('Pair with your computer'), findsOneWidget);
    await expectLater(find.byType(MaterialApp), matchesGoldenFile('goldens/home-empty.png'));
  });

  testWidgets('add menu', (tester) async {
    await phone(tester);
    await tester.pumpWidget(_app(await _store()));
    await tester.pumpAndSettle();
    await tester.tap(find.byIcon(Icons.add));
    await tester.pumpAndSettle();
    expect(find.text('Pair with a computer'), findsOneWidget);
    await expectLater(find.byType(MaterialApp), matchesGoldenFile('goldens/add-menu.png'));
  });

  testWidgets('server form', (tester) async {
    await phone(tester);
    final store = await _store();
    await tester.pumpWidget(_app(store, home: ServerForm(server: store.server('s3'))));
    await tester.pumpAndSettle();
    expect(find.text('Edit server'), findsOneWidget);
    await expectLater(find.byType(MaterialApp), matchesGoldenFile('goldens/server-form.png'));
  });

  testWidgets('pair screen', (tester) async {
    await phone(tester);
    await tester.pumpWidget(_app(await _store(), home: const PairScreen(scanner: false)));
    await tester.pumpAndSettle();
    await expectLater(find.byType(MaterialApp), matchesGoldenFile('goldens/pair.png'));
  });

  List<RunResult> demoResults() => [
        RunResult('docker ps --format "{{.Names}}: {{.Status}}"')
          ..append('web: Up 3 days\napi: Up 3 days\npostgres: Up 3 days (healthy)\n')
          ..running = false
          ..exitCode = 0
          ..took = const Duration(milliseconds: 241),
        RunResult('df -h /')
          ..append('Filesystem      Size  Used Avail Use% Mounted on\n/dev/sda1        40G   33G  7.2G  82% /\n')
          ..running = false
          ..exitCode = 0
          ..took = const Duration(milliseconds: 96),
      ];

  Future<void> openFromList(WidgetTester tester, AppStore store, Widget screen, {bool settle = true}) async {
    await tester.pumpWidget(_app(store, home: Builder(builder: (context) => const Scaffold())));
    final nav = tester.state<NavigatorState>(find.byType(Navigator).first);
    nav.push(MaterialPageRoute<void>(builder: (_) => screen));
    if (settle) {
      await tester.pumpAndSettle();
    } else {
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 600));
    }
  }

  testWidgets('server screen with health and results', (tester) async {
    await phone(tester);
    final store = await _store();
    final server = store.server('s1')!;
    await openFromList(tester, store, TargetScreen(target: server, autoConnect: false, initialResults: demoResults()));
    final scope = AppScope.of(tester.element(find.byType(TargetScreen)));
    scope.sessions.of(server)
      ..fakeConnected = true
      ..health = Health.parse(
        '1209600 0\n@@hostdeck@@\n0.42 0.30 0.22 1/1 1\n@@hostdeck@@\n2\n@@hostdeck@@\nMemTotal: 4000000 kB\nMemAvailable: 1000000 kB\n@@hostdeck@@\n/dev/sda1 100 82 18 82% /',
      );
    scope.sessions.refresh();
    await tester.pumpAndSettle();
    await expectLater(find.byType(MaterialApp), matchesGoldenFile('goldens/server.png'));
  });

  testWidgets('docker tab', (tester) async {
    await phone(tester);
    final store = await _store();
    final server = store.server('s1')!;
    await openFromList(tester, store, TargetScreen(target: server, autoConnect: false, initialTab: 3, initialDocker: parseDocker(dockerSample())));
    final scope = AppScope.of(tester.element(find.byType(TargetScreen)));
    scope.sessions.of(server).fakeConnected = true;
    scope.sessions.refresh();
    await tester.pumpAndSettle();
    expect(find.text('5 running'), findsOneWidget);
    expect(find.text('App folder'), findsOneWidget);
    await expectLater(find.byType(MaterialApp), matchesGoldenFile('goldens/docker.png'));
  });

  testWidgets('computer screen', (tester) async {
    await phone(tester);
    final store = await _store();
    final computer = store.computer('c1')!;
    await openFromList(tester, store, TargetScreen(target: computer, autoConnect: false, initialResults: [
      RunResult('git -C ~/projects/hostdeck pull')
        ..append('Updating 896eaeb..47c88de\nFast-forward\n 12 files changed, 1840 insertions(+)\n')
        ..running = false
        ..exitCode = 0
        ..took = const Duration(milliseconds: 1320),
    ]));
    final scope = AppScope.of(tester.element(find.byType(TargetScreen)));
    scope.sessions.of(computer).fakeConnected = true;
    scope.sessions.refresh();
    await tester.pumpAndSettle();
    await expectLater(find.byType(MaterialApp), matchesGoldenFile('goldens/computer.png'));
  });

  testWidgets('result cards', (tester) async {
    await phone(tester);
    final store = await _store();
    final ok = RunResult('df -h')
      ..append('Filesystem      Size  Used Avail Use% Mounted on\n/dev/sda1        40G   33G  7.2G  82% /\ntmpfs           2.0G     0  2.0G   0% /dev/shm\n')
      ..running = false
      ..exitCode = 0
      ..took = const Duration(milliseconds: 184);
    final failed = RunResult('systemctl restart nginx')
      ..append('Job for nginx.service failed because the control process exited with error code.\n')
      ..running = false
      ..exitCode = 1
      ..took = const Duration(milliseconds: 912);
    final running = RunResult('docker compose pull')..append('Pulling web ... downloading\n');
    await tester.pumpWidget(_app(
      store,
      home: Scaffold(
        appBar: AppBar(title: const Text('web-1')),
        body: ListView(padding: const EdgeInsets.all(12), children: [
          for (final r in [running, failed, ok]) ResultCard(result: r, onStop: () {}, onAgain: () {}),
        ]),
      ),
    ));
    await tester.pump(const Duration(milliseconds: 100));
    await expectLater(find.byType(MaterialApp), matchesGoldenFile('goldens/results.png'));
  });

  testWidgets('terminal', (tester) async {
    await phone(tester);
    final terminal = Terminal(maxLines: 1000);
    terminal.write('Welcome to Ubuntu 24.04 LTS\r\n\r\n');
    terminal.write('\x1b[1;32mubuntu@web-1\x1b[0m:\x1b[1;34m~\x1b[0m\$ docker ps\r\n');
    terminal.write('CONTAINER ID   IMAGE          STATUS         PORTS\r\n');
    terminal.write('3f2a9c1e4b7d   nginx:1.27     Up 3 days      0.0.0.0:80->80/tcp\r\n');
    terminal.write('9b1c2d3e4f5a   postgres:16    Up 3 days      5432/tcp\r\n');
    terminal.write('\x1b[1;32mubuntu@web-1\x1b[0m:\x1b[1;34m~\x1b[0m\$ ');
    await openFromList(
      tester,
      await _store(),
      Scaffold(
        appBar: AppBar(title: const Text('web-1')),
        body: Container(
          color: terminalTheme.background,
          child: Column(children: [
            Expanded(
              child: TerminalView(
                terminal,
                theme: terminalTheme,
                padding: const EdgeInsets.all(6),
                textStyle: const TerminalStyle(fontFamily: 'IBMPlexMono', fontSize: 13),
              ),
            ),
            TerminalKeyBar(ctrl: true, alt: false, onCtrl: () {}, onAlt: () {}, onKey: (_) {}, onText: (_) {}, onPaste: () {}, onKeyboard: () {}),
          ]),
        ),
      ),
      settle: false,
    );
    await expectLater(find.byType(MaterialApp), matchesGoldenFile('goldens/terminal.png'));
  });

  testWidgets('pairing link errors are shown', (tester) async {
    await phone(tester);
    await tester.pumpWidget(_app(await _store(), home: const PairScreen(scanner: false)));
    await tester.pumpAndSettle();
    await tester.tap(find.text('Paste a pairing link instead'));
    await tester.pumpAndSettle();
    await tester.enterText(find.byType(TextField).last, 'https://example.com');
    await tester.tap(find.text('Pair'));
    await tester.pumpAndSettle();
    expect(find.textContaining('not a Hostdeck pairing code'), findsOneWidget);
  });

  test('describeError keeps messages short', () {
    expect(describeError(const ConnectError('x')), 'x');
    expect(describeError(const SocketException('Connection refused')), contains('refused'));
  });
}
