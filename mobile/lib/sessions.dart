// Live connections, shared by the Run, Terminal and Files tabs of a target.
import 'dart:async';
import 'dart:convert';

import 'package:dartssh2/dartssh2.dart';
import 'package:flutter/foundation.dart';

import 'models.dart';
import 'ssh/connector.dart';
import 'ssh/health.dart';
import 'store.dart';

enum LinkState { idle, connecting, connected, error }

class Live {
  Live(this.target);

  final Target target;
  LinkState state = LinkState.idle;

  /// Progress while connecting, or the error after a failure.
  String message = '';
  Connection? conn;
  SftpClient? _sftp;
  Health? health;
  Timer? _healthTimer;
  Future<void>? _pending;

  /// Lets screenshot tests show a connected screen without a server.
  @visibleForTesting
  bool fakeConnected = false;

  bool get connected => fakeConnected || (state == LinkState.connected && conn != null && !conn!.isClosed);
  String get via => conn?.via ?? '';
  SSHClient get client {
    final c = conn;
    if (c == null || c.isClosed) throw const ConnectError('Not connected.');
    return c.client;
  }

  Future<SftpClient> sftp() async => _sftp ??= await client.sftp();
}

class Sessions extends ChangeNotifier {
  Sessions(this.store, this.connector);

  final AppStore store;
  final Connector connector;
  final Map<String, Live> _live = {};

  Live of(Target t) => _live.putIfAbsent(t.id, () => Live(t));

  bool isConnected(String id) => _live[id]?.connected ?? false;

  /// Redraw everything that shows connection state.
  void refresh() => notifyListeners();

  /// Connect (or reuse the connection). Throws [ConnectError] on failure.
  Future<Live> connect(Target t) async {
    final live = of(t);
    if (live.connected) return live;
    if (live._pending != null) {
      await live._pending;
      if (live.connected) return live;
      throw ConnectError(live.message);
    }
    final work = _open(live);
    live._pending = work;
    try {
      await work;
    } finally {
      live._pending = null;
    }
    if (!live.connected) throw ConnectError(live.message);
    return live;
  }

  Future<void> _open(Live live) async {
    final t = live.target;
    live
      ..state = LinkState.connecting
      ..message = 'Connecting…';
    notifyListeners();
    try {
      final Connection conn;
      if (t is Computer) {
        conn = await connector.connectComputer(t, await store.phoneKey(), onStatus: (m) {
          live.message = m;
          notifyListeners();
        });
      } else {
        conn = await connector.connectServer(t as Server, secretsFor: store.secretsFor, lookup: store.server, computerLookup: store.computer, phoneKey: store.phoneKey);
        store.touch(t.id);
      }
      live
        ..conn = conn
        ..state = LinkState.connected
        ..message = '';
      conn.done.whenComplete(() => _closed(live, conn));
      notifyListeners();
      if (t is Computer) {
        // Keep the addresses and the relay up to date for next time.
        runJson(conn.client, 'hostdeck:info').then((info) {
          t.applyInfo(info);
          store.saveComputer(t);
        }).catchError((_) {});
      }
      refreshHealth(live);
      live._healthTimer?.cancel();
      live._healthTimer = Timer.periodic(const Duration(seconds: 30), (_) => refreshHealth(live));
    } catch (e) {
      live
        ..state = LinkState.error
        ..message = describeError(e);
      notifyListeners();
    }
  }

  void _closed(Live live, Connection conn) {
    if (live.conn != conn) return;
    live._healthTimer?.cancel();
    live
      ..conn = null
      .._sftp = null
      ..health = null
      ..state = LinkState.idle
      ..message = 'Disconnected.';
    notifyListeners();
  }

  void disconnect(String id) {
    final live = _live[id];
    if (live == null) return;
    live._healthTimer?.cancel();
    final conn = live.conn;
    live
      ..conn = null
      .._sftp = null
      ..health = null
      ..state = LinkState.idle
      ..message = '';
    conn?.close();
    notifyListeners();
  }

  void disconnectAll() {
    for (final id in _live.keys.toList()) {
      disconnect(id);
    }
  }

  Future<void> refreshHealth(Live live) async {
    if (!live.connected) return;
    try {
      final client = live.client;
      if (live.target.isComputer) {
        final res = await client.runWithResult('hostdeck:health');
        live.health = Health.fromAgentJson(utf8.decode(res.stdout, allowMalformed: true));
      } else {
        final res = await client.runWithResult(healthCommand, stderr: false);
        final h = Health.parse(utf8.decode(res.stdout, allowMalformed: true));
        live.health = h.isEmpty ? null : h;
      }
      notifyListeners();
    } catch (_) {
      // Health is a nice-to-have: ignore failures (Windows servers, BusyBox…).
    }
  }
}
