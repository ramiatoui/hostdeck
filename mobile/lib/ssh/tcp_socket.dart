import 'dart:async';
import 'dart:io';
import 'dart:typed_data';

import 'package:dartssh2/dartssh2.dart';

/// A TCP socket for SSH with Nagle's algorithm turned off, so keystrokes and
/// file requests are sent at once instead of waiting up to 40 ms each.
class TcpSocket implements SSHSocket {
  TcpSocket._(this._socket);

  final Socket _socket;

  static Future<TcpSocket> connect(String host, int port, {Duration timeout = const Duration(seconds: 10)}) async {
    final socket = await Socket.connect(host, port, timeout: timeout);
    socket.setOption(SocketOption.tcpNoDelay, true);
    return TcpSocket._(socket);
  }

  /// Connect to the first of [hosts] that answers. Returns null if none does.
  static Future<TcpSocket?> race(List<String> hosts, int port, {Duration timeout = const Duration(seconds: 3)}) {
    if (hosts.isEmpty) return Future.value(null);
    final done = Completer<TcpSocket?>();
    var pending = hosts.length;
    for (final host in hosts) {
      connect(host, port, timeout: timeout).then((s) {
        if (done.isCompleted) {
          s.destroy();
        } else {
          done.complete(s);
        }
      }, onError: (_) {
        pending -= 1;
        if (pending == 0 && !done.isCompleted) done.complete(null);
      });
    }
    return done.future;
  }

  String get remote => '${_socket.remoteAddress.address}:${_socket.remotePort}';

  @override
  Stream<Uint8List> get stream => _socket;

  @override
  StreamSink<List<int>> get sink => _socket;

  @override
  Future<void> get done => _socket.done;

  @override
  Future<void> close() => _socket.close();

  @override
  void destroy() => _socket.destroy();

  @override
  Future<void> flush() => _socket.flush();
}
