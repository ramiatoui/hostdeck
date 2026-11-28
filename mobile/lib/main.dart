import 'package:flutter/material.dart';

import 'sessions.dart';
import 'ssh/connector.dart';
import 'store.dart';
import 'ui/home_screen.dart';
import 'ui/prompts.dart';
import 'ui/scope.dart';
import 'ui/theme.dart';

Future<void> main() async {
  WidgetsFlutterBinding.ensureInitialized();
  final store = AppStore();
  await store.load();
  final navigatorKey = GlobalKey<NavigatorState>();
  final sessions = Sessions(store, Connector(hosts: store, prompter: DialogPrompter(navigatorKey)));
  runApp(HostdeckApp(store: store, sessions: sessions, navigatorKey: navigatorKey));
}

class HostdeckApp extends StatelessWidget {
  const HostdeckApp({super.key, required this.store, required this.sessions, required this.navigatorKey, this.themeMode = ThemeMode.system});

  final AppStore store;
  final Sessions sessions;
  final GlobalKey<NavigatorState> navigatorKey;
  final ThemeMode themeMode;

  @override
  Widget build(BuildContext context) {
    return AppScope(
      store: store,
      sessions: sessions,
      child: MaterialApp(
        title: 'Hostdeck',
        debugShowCheckedModeBanner: false,
        navigatorKey: navigatorKey,
        theme: buildTheme(Brightness.light),
        darkTheme: buildTheme(Brightness.dark),
        themeMode: themeMode,
        home: const HomeScreen(),
      ),
    );
  }
}
