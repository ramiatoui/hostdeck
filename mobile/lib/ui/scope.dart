import 'package:flutter/widgets.dart';

import '../sessions.dart';
import '../store.dart';

/// Gives every screen the store and the live connections.
class AppScope extends InheritedWidget {
  const AppScope({super.key, required this.store, required this.sessions, required super.child});

  final AppStore store;
  final Sessions sessions;

  static AppScope of(BuildContext context) {
    final scope = context.dependOnInheritedWidgetOfExactType<AppScope>();
    assert(scope != null, 'AppScope missing');
    return scope!;
  }

  @override
  bool updateShouldNotify(AppScope oldWidget) => store != oldWidget.store || sessions != oldWidget.sessions;
}
