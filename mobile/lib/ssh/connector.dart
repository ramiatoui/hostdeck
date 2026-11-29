// Opening SSH connections: to your servers (with jump hosts, every login
// method and host key checks) and to paired computers (on the local network
// first, then through the relay server).
import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:dartssh2/dartssh2.dart';

import '../models.dart';
import 'keys.dart';
import 'pairing.dart';
import 'tcp_socket.dart';

enum HostKeyAnswer { trust, once, reject }

class PromptLabel {
  const PromptLabel({required this.name, required this.host, required this.port, required this.username});
  final String name;
  final String host;
  final int port;
  final String username;

  String get address => '$username@$host${port == 22 ? '' : ':$port'}';
}

/// Questions the connector needs answered by the person (dialogs in the app).
abstract class Prompter {
  Future<String?> password(PromptLabel who);
  Future<String?> passphrase(PromptLabel who, {required bool retry});
  Future<List<String>?> keyboardInteractive(PromptLabel who, SSHUserInfoRequest request);
  Future<HostKeyAnswer> hostKey(PromptLabel who, {required String type, required String fingerprint, String? previous});
}

abstract class HostKeyStore {
  KnownHost? knownHost(String host, int port);
  void trustHost(String host, int port, KnownHost key);
}

class ConnectError implements Exception {
  const ConnectError(this.message, {this.cancelled = false});
  final String message;
  final bool cancelled;
  @override
  String toString() => message;
}

/// An open connection, plus the hops it goes through (jump hosts, relay).
class Connection {
  Connection(this.client, this.hops, {this.via = ''});

  final SSHClient client;
  final List<SSHClient> hops;

  /// 'lan' or 'relay' for computers, '' for servers.
  final String via;

  bool get isClosed => client.isClosed;
  Future<void> get done => client.done;

  void close() {
    client.close();
    for (final h in hops.reversed) {
      h.close();
    }
  }
}

const legacyAlgorithms = SSHAlgorithms(
  kex: [
    SSHKexType.x25519Rfc,
    SSHKexType.x25519,
    SSHKexType.nistp521,
    SSHKexType.nistp384,
    SSHKexType.nistp256,
    SSHKexType.dhGexSha256,
    SSHKexType.dh14Sha256,
    SSHKexType.dhGexSha1,
    SSHKexType.dh14Sha1,
    SSHKexType.dh1Sha1,
  ],
  hostkey: [
    SSHHostkeyType.ed25519,
    SSHHostkeyType.rsaSha512,
    SSHHostkeyType.rsaSha256,
    SSHHostkeyType.ecdsa521,
    SSHHostkeyType.ecdsa384,
    SSHHostkeyType.ecdsa256,
    SSHHostkeyType.rsaSha1,
  ],
  cipher: [
    SSHCipherType.aes256gcm,
    SSHCipherType.aes128gcm,
    SSHCipherType.chacha20poly1305,
    SSHCipherType.aes256ctr,
    SSHCipherType.aes128ctr,
    SSHCipherType.aes256cbc,
    SSHCipherType.aes128cbc,
  ],
  mac: [
    SSHMacType.hmacSha256Etm,
    SSHMacType.hmacSha512Etm,
    SSHMacType.hmacSha256,
    SSHMacType.hmacSha512,
    SSHMacType.hmacSha1,
    SSHMacType.hmacMd5,
  ],
);

String describeError(Object e) {
  if (e is ConnectError) return e.message;
  if (e is SSHAuthFailError) return 'Sign-in was refused. Check the username, password or key.';
  if (e is SSHAuthAbortError) return 'Sign-in was stopped: ${e.message}';
  if (e is SSHHostkeyError) return 'The server’s identity could not be verified.';
  if (e is SSHHandshakeError) return 'The connection failed during setup: ${e.message}';
  if (e is SSHDisconnectError) return 'The server closed the connection: ${e.message}';
  if (e is SSHChannelOpenError) return 'The server refused to open a channel: ${e.description}';
  if (e is SSHSocketError) return 'The connection was lost: ${e.error}';
  if (e is SftpStatusError) return e.message.isEmpty ? 'The server refused (code ${e.code}).' : e.message;
  if (e is SocketException) {
    final msg = e.osError?.message ?? e.message;
    if (RegExp('refused', caseSensitive: false).hasMatch(msg)) return 'Nothing is listening on that port (connection refused).';
    if (RegExp('lookup|resolve|host', caseSensitive: false).hasMatch(msg)) return 'The address could not be found. Check the host name.';
    if (RegExp('timed out|timeout', caseSensitive: false).hasMatch(msg)) return 'No answer from the server (timed out).';
    if (RegExp('unreachable', caseSensitive: false).hasMatch(msg)) return 'The network cannot reach this address.';
    return msg;
  }
  if (e is TimeoutException) return 'No answer in time.';
  if (e is FormatException) return e.message;
  if (e is KeyNeedsPassphrase) return e.toString();
  return e.toString();
}

class Connector {
  Connector({required this.hosts, required this.prompter, this.loginTimeout = const Duration(seconds: 40)});

  final HostKeyStore hosts;
  final Prompter prompter;
  final Duration loginTimeout;

  // ---- servers -------------------------------------------------------------

  /// Connect to a server. Its jump host can be another server or a paired
  /// computer ([computerLookup] and [phoneKey] are needed for that).
  Future<Connection> connectServer(
    Server s, {
    required Future<ServerSecrets> Function(String id) secretsFor,
    required Server? Function(String id) lookup,
    Computer? Function(String id)? computerLookup,
    Future<SSHKeyPair> Function()? phoneKey,
    List<String> chain = const [],
  }) async {
    if (chain.length > 5 || chain.contains(s.id)) throw const ConnectError('The jump host chain loops or is too long.');
    final hops = <SSHClient>[];
    SSHSocket socket;
    if (s.jumpId.isNotEmpty) {
      final Connection jc;
      final String jumpName;
      final computer = computerLookup?.call(s.jumpId);
      if (computer != null && phoneKey != null) {
        jumpName = computer.name;
        jc = await connectComputer(computer, await phoneKey());
      } else {
        final jump = lookup(s.jumpId);
        if (jump == null) throw ConnectError('The jump host of ${s.name} no longer exists. Edit the server.');
        jumpName = jump.name;
        jc = await connectServer(jump, secretsFor: secretsFor, lookup: lookup, computerLookup: computerLookup, phoneKey: phoneKey, chain: [...chain, s.id]);
      }
      hops
        ..addAll(jc.hops)
        ..add(jc.client);
      try {
        socket = await jc.client.forwardLocal(s.host, s.port);
      } catch (e) {
        for (final h in hops.reversed) {
          h.close();
        }
        throw ConnectError(computer != null
            ? '$jumpName could not reach ${s.host}:${s.port}. If this is a Vagrant machine, start it there with vagrant up.'
            : '$jumpName could not reach ${s.host}:${s.port}.');
      }
    } else {
      try {
        socket = await TcpSocket.connect(s.host, s.port);
      } catch (e) {
        throw ConnectError(describeError(e));
      }
    }

    final secrets = await secretsFor(s.id);
    final label = PromptLabel(name: s.name, host: s.host, port: s.port, username: s.username);
    var cancelled = false;

    List<SSHKeyPair>? identities;
    if (s.auth == AuthType.key) {
      if (secrets.keyText.isEmpty) {
        socket.destroy();
        throw ConnectError('No private key is saved for ${s.name}. Edit the server and paste or load the key.');
      }
      String? passphrase = secrets.passphrase.isEmpty ? null : secrets.passphrase;
      for (var attempt = 0;; attempt++) {
        try {
          identities = parsePrivateKey(secrets.keyText, passphrase);
          break;
        } on KeyNeedsPassphrase catch (e) {
          if (attempt >= 3) {
            socket.destroy();
            throw ConnectError(e.toString());
          }
          passphrase = await prompter.passphrase(label, retry: e.wrong);
          if (passphrase == null) {
            socket.destroy();
            throw const ConnectError('Cancelled.', cancelled: true);
          }
        } on FormatException catch (e) {
          socket.destroy();
          throw ConnectError(e.message);
        }
      }
    }

    var usedSavedPassword = false;
    final client = SSHClient(
      socket,
      username: s.username,
      identities: identities,
      algorithms: s.legacyAlgorithms ? legacyAlgorithms : const SSHAlgorithms(),
      keepAliveInterval: s.keepAlive > 0 ? Duration(seconds: s.keepAlive) : null,
      onVerifyHostKey: (type, fp) => _verify(label, type, utf8.decode(fp)),
      onPasswordRequest: s.auth == AuthType.key
          ? null
          : () async {
              if (!s.askPassword && secrets.password.isNotEmpty && !usedSavedPassword) {
                usedSavedPassword = true;
                return secrets.password;
              }
              final pw = await prompter.password(label);
              if (pw == null) cancelled = true;
              return pw;
            },
      onUserInfoRequest: (req) async {
        if (req.prompts.isEmpty) return <String>[];
        // Answer a lone password prompt with the saved password once.
        if (req.prompts.length == 1 &&
            RegExp('password', caseSensitive: false).hasMatch(req.prompts.first.promptText) &&
            !s.askPassword &&
            secrets.password.isNotEmpty &&
            !usedSavedPassword) {
          usedSavedPassword = true;
          return [secrets.password];
        }
        final answers = await prompter.keyboardInteractive(label, req);
        if (answers == null) cancelled = true;
        return answers;
      },
    );
    try {
      await _signIn(client);
    } catch (e) {
      client.close();
      for (final h in hops.reversed) {
        h.close();
      }
      if (cancelled) throw const ConnectError('Cancelled.', cancelled: true);
      throw ConnectError(describeError(e));
    }
    return Connection(client, hops);
  }

  Future<void> _signIn(SSHClient client) async {
    await client.authenticated.timeout(loginTimeout, onTimeout: () {
      throw const ConnectError('Signing in took too long.');
    });
  }

  Future<bool> _verify(PromptLabel who, String type, String fingerprint) async {
    final known = hosts.knownHost(who.host, who.port);
    if (known != null && known.fingerprint == fingerprint) return true;
    final answer = await prompter.hostKey(who, type: type, fingerprint: fingerprint, previous: known?.fingerprint);
    if (answer == HostKeyAnswer.trust) hosts.trustHost(who.host, who.port, KnownHost(type, fingerprint));
    return answer != HostKeyAnswer.reject;
  }

  // ---- computers -------------------------------------------------------------

  /// Connect to a paired computer: directly on the local network when it
  /// answers there, otherwise through its relay server.
  Future<Connection> connectComputer(Computer c, SSHKeyPair phoneKey, {void Function(String status)? onStatus}) async {
    Object? lanError;
    if (c.lanEnabled && c.addresses.isNotEmpty) {
      onStatus?.call('Looking for ${c.name} on this network…');
      final socket = await TcpSocket.race(c.addresses, c.port);
      if (socket != null) {
        try {
          return Connection(await _agentClient(socket, c.hostKey, phoneKey, 'hostdeck'), const [], via: 'lan');
        } catch (e) {
          lanError = e;
        }
      }
    }
    final relay = c.relay;
    if (relay == null) {
      if (lanError != null) throw ConnectError(describeError(lanError));
      throw ConnectError('${c.name} is not reachable on this network. Connect to the same Wi-Fi, or choose a server under “From anywhere” in Phone access on your computer.');
    }
    onStatus?.call('Connecting through ${relay.host}…');
    SSHClient hop;
    try {
      final socket = await TcpSocket.connect(relay.host, relay.port);
      final label = PromptLabel(name: relay.host, host: relay.host, port: relay.port, username: relay.username);
      hop = SSHClient(
        socket,
        username: relay.username,
        identities: [phoneKey],
        onVerifyHostKey: (type, fp) {
          final got = utf8.decode(fp);
          if (relay.hostKey != null) return got == relay.hostKey;
          return _verify(label, type, got);
        },
      );
      await _signIn(hop);
    } catch (e) {
      throw ConnectError('Could not reach ${c.name} through ${relay.host}: ${describeError(e)}');
    }
    try {
      final channel = await hop.forwardLocal('127.0.0.1', relay.tunnelPort);
      return Connection(await _agentClient(channel, c.hostKey, phoneKey, 'hostdeck'), [hop], via: 'relay');
    } catch (e) {
      hop.close();
      if (e is SSHChannelOpenError) {
        throw ConnectError('${relay.host} is reachable, but ${c.name} is not connected to it right now. Is the computer on, awake and running Hostdeck?');
      }
      throw ConnectError(describeError(e));
    }
  }

  Future<SSHClient> _agentClient(SSHSocket socket, String pinned, SSHKeyPair key, String username, {Duration? timeout, void Function()? onVerified}) async {
    var mismatch = false;
    final client = SSHClient(
      socket,
      username: username,
      identities: [key],
      keepAliveInterval: const Duration(seconds: 20),
      onVerifyHostKey: (type, fp) {
        final ok = utf8.decode(fp) == pinned;
        if (!ok) mismatch = true;
        if (ok) onVerified?.call();
        return ok;
      },
    );
    try {
      await client.authenticated.timeout(timeout ?? loginTimeout, onTimeout: () {
        throw const ConnectError('Signing in took too long.');
      });
    } catch (e) {
      client.close();
      if (mismatch) throw const ConnectError('This is not the computer you paired with: its key is different. If you reinstalled Hostdeck there, pair again.');
      if (e is SSHAuthFailError) throw const ConnectError('The computer did not accept this phone. It may have been removed there: pair again.');
      rethrow;
    }
    return client;
  }

  // ---- pairing ---------------------------------------------------------------

  /// Pair with a computer from its QR code. The person must approve the phone
  /// on the computer; [onStatus] says when that is awaited.
  Future<Computer> pair(PairPayload p, SSHKeyPair phoneKey, String phoneName, {void Function(String status)? onStatus}) async {
    if (p.addresses.isEmpty) throw const ConnectError('The pairing code has no network address. Connect your computer to the network and show a new code.');
    onStatus?.call('Looking for ${p.name} on this network…');
    final socket = await TcpSocket.race(p.addresses, p.port, timeout: const Duration(seconds: 5));
    if (socket == null) {
      throw ConnectError('${p.name} did not answer on this network. Make sure your phone is on the same Wi-Fi as the computer, and that its firewall allows Hostdeck (port ${p.port}).');
    }
    final name = phoneName.trim().isEmpty ? 'Phone' : phoneName.trim();
    final SSHClient client;
    try {
      client = await _agentClient(
        socket,
        p.hostKey,
        phoneKey,
        'pair:${p.token}:${Uri.encodeComponent(name)}',
        timeout: const Duration(minutes: 3),
        onVerified: () => onStatus?.call('Approve “$name” on ${p.name}…'),
      );
    } on SSHAuthFailError {
      throw const ConnectError('Pairing was not allowed on the computer, or the code expired. Show a new code and try again.');
    } on ConnectError catch (e) {
      if (e.message.startsWith('The computer did not accept')) {
        throw const ConnectError('Pairing was not allowed on the computer, or the code expired. Show a new code and try again.');
      }
      rethrow;
    }
    try {
      final info = await runJson(client, 'hostdeck:info');
      final computer = Computer(
        id: p.id.isNotEmpty ? p.id : (info['id'] as String? ?? p.hostKey),
        name: p.name,
        hostKey: p.hostKey,
        addresses: p.addresses,
        port: p.port,
        os: p.os,
        pairedAt: DateTime.now().millisecondsSinceEpoch,
      )..applyInfo(info);
      return computer;
    } finally {
      client.close();
    }
  }
}

/// Run a Hostdeck built-in command on a computer and decode its JSON answer.
Future<Map<String, dynamic>> runJson(SSHClient client, String command) async {
  final res = await client.runWithResult(command);
  final out = utf8.decode(res.stdout, allowMalformed: true).trim();
  if (res.exitCode != 0 || out.isEmpty) {
    final err = utf8.decode(res.stderr, allowMalformed: true).trim();
    throw ConnectError(err.isEmpty ? 'The computer could not answer “$command”.' : err);
  }
  return jsonDecode(out) as Map<String, dynamic>;
}
