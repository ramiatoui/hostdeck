// Everything the app keeps on the phone. The server list, paired computers,
// trusted host keys and command history go to one JSON file in the app's
// private folder; passwords, private keys and this phone's own key go to
// Android's secure storage (encrypted with a key from the Android Keystore).
import 'dart:convert';
import 'dart:io';
import 'dart:math';

import 'package:dartssh2/dartssh2.dart';
import 'package:flutter/foundation.dart';
import 'package:flutter_secure_storage/flutter_secure_storage.dart';
import 'package:path_provider/path_provider.dart';

import 'models.dart';
import 'ssh/connector.dart';
import 'ssh/keys.dart';

abstract class FileBackend {
  Future<String?> read();
  Future<void> write(String text);
}

abstract class SecretBackend {
  Future<String?> read(String key);
  Future<void> write(String key, String value);
  Future<void> delete(String key);
}

class AppFileBackend implements FileBackend {
  Future<File> _file() async => File('${(await getApplicationSupportDirectory()).path}${Platform.pathSeparator}hostdeck.json');

  @override
  Future<String?> read() async {
    final f = await _file();
    return await f.exists() ? f.readAsString() : null;
  }

  @override
  Future<void> write(String text) async {
    final f = await _file();
    final tmp = File('${f.path}.tmp');
    await tmp.writeAsString(text, flush: true);
    await tmp.rename(f.path);
  }
}

class SecureSecretBackend implements SecretBackend {
  final _s = const FlutterSecureStorage();
  @override
  Future<String?> read(String key) => _s.read(key: key);
  @override
  Future<void> write(String key, String value) => _s.write(key: key, value: value);
  @override
  Future<void> delete(String key) => _s.delete(key: key);
}

class MemoryFileBackend implements FileBackend {
  String? text;
  @override
  Future<String?> read() async => text;
  @override
  Future<void> write(String t) async => text = t;
}

class MemorySecretBackend implements SecretBackend {
  final values = <String, String>{};
  @override
  Future<String?> read(String key) async => values[key];
  @override
  Future<void> write(String key, String value) async => values[key] = value;
  @override
  Future<void> delete(String key) async => values.remove(key);
}

/// Addresses that mean "this machine": from the phone they must go through
/// the computer the server was copied from.
bool isLoopback(String host) {
  final h = host.trim().toLowerCase();
  return h == 'localhost' || h == '::1' || h == '[::1]' || h.startsWith('127.');
}

String newId() {
  final r = Random.secure();
  return List.generate(8, (_) => r.nextInt(256).toRadixString(16).padLeft(2, '0')).join();
}

class Snippet {
  const Snippet(this.name, this.command);
  final String name;
  final String command;
}

class AppStore extends ChangeNotifier implements HostKeyStore {
  AppStore({FileBackend? files, SecretBackend? secrets})
      : files = files ?? AppFileBackend(),
        secrets = secrets ?? SecureSecretBackend();

  final FileBackend files;
  final SecretBackend secrets;

  final List<Server> servers = [];
  final List<Computer> computers = [];
  final Map<String, KnownHost> knownHosts = {};
  final Map<String, List<String>> history = {};
  final List<Snippet> snippets = [];
  String phoneName = 'Android phone';
  bool loaded = false;

  static const _historyLimit = 50;

  Future<void> load() async {
    try {
      final text = await files.read();
      if (text != null && text.isNotEmpty) {
        final j = jsonDecode(text) as Map<String, dynamic>;
        servers
          ..clear()
          ..addAll(((j['servers'] as List?) ?? const []).map((e) => Server.fromJson((e as Map).cast<String, dynamic>())));
        computers
          ..clear()
          ..addAll(((j['computers'] as List?) ?? const []).map((e) => Computer.fromJson((e as Map).cast<String, dynamic>())));
        knownHosts.clear();
        ((j['knownHosts'] as Map?) ?? const {}).forEach((k, v) {
          final m = (v as Map).cast<String, dynamic>();
          knownHosts[k as String] = KnownHost(m['type'] as String? ?? '', m['fingerprint'] as String);
        });
        history.clear();
        ((j['history'] as Map?) ?? const {}).forEach((k, v) => history[k as String] = (v as List).whereType<String>().toList());
        snippets
          ..clear()
          ..addAll(((j['snippets'] as List?) ?? const []).map((e) {
            final m = (e as Map).cast<String, dynamic>();
            return Snippet(m['name'] as String? ?? '', m['command'] as String? ?? '');
          }));
        phoneName = (j['phoneName'] as String?) ?? phoneName;
      }
    } catch (e) {
      debugPrint('Could not read saved data: $e');
    }
    loaded = true;
    notifyListeners();
  }

  Future<void> save() async {
    final j = {
      'version': 1,
      'servers': servers.map((s) => s.toJson()).toList(),
      'computers': computers.map((c) => c.toJson()).toList(),
      'knownHosts': knownHosts.map((k, v) => MapEntry(k, v.toJson())),
      'history': history,
      'snippets': snippets.map((s) => {'name': s.name, 'command': s.command}).toList(),
      'phoneName': phoneName,
    };
    await files.write(const JsonEncoder.withIndent(' ').convert(j));
    notifyListeners();
  }

  // ---- servers ---------------------------------------------------------------

  Server? server(String id) {
    for (final s in servers) {
      if (s.id == id) return s;
    }
    return null;
  }

  Computer? computer(String id) {
    for (final c in computers) {
      if (c.id == id) return c;
    }
    return null;
  }

  Target? target(String id) => server(id) ?? computer(id);

  Future<ServerSecrets> secretsFor(String id) async {
    final raw = await secrets.read('server.$id');
    if (raw == null) return const ServerSecrets();
    try {
      return ServerSecrets.fromJson(jsonDecode(raw) as Map<String, dynamic>);
    } catch (_) {
      return const ServerSecrets();
    }
  }

  Future<void> saveServer(Server s, {ServerSecrets? newSecrets}) async {
    final i = servers.indexWhere((x) => x.id == s.id);
    if (i >= 0) {
      servers[i] = s;
    } else {
      servers.add(s);
    }
    if (newSecrets != null) {
      if (newSecrets.isEmpty) {
        await secrets.delete('server.${s.id}');
      } else {
        await secrets.write('server.${s.id}', jsonEncode(newSecrets.toJson()));
      }
    }
    await save();
  }

  Future<void> deleteServer(String id) async {
    servers.removeWhere((s) => s.id == id);
    for (final s in servers) {
      if (s.jumpId == id) s.jumpId = '';
    }
    history.remove(id);
    await secrets.delete('server.$id');
    await save();
  }

  Future<void> touch(String id) async {
    final s = server(id);
    if (s != null) {
      s.lastUsedAt = DateTime.now().millisecondsSinceEpoch;
      await save();
    }
  }

  /// Add servers copied from a computer (`hostdeck:servers`). Servers with the
  /// same id are updated. Servers on the computer itself (127.0.0.1, such as
  /// Vagrant machines) are reached through [viaComputerId]. Returns how many
  /// were added and updated.
  Future<({int added, int updated})> importFromComputer(Map<String, dynamic> payload, {String? viaComputerId}) async {
    var added = 0;
    var updated = 0;
    for (final raw in ((payload['servers'] as List?) ?? const [])) {
      final j = (raw as Map).cast<String, dynamic>();
      final s = Server.fromJson(j);
      if (viaComputerId != null && s.jumpId.isEmpty && isLoopback(s.host)) s.jumpId = viaComputerId;
      final exists = server(s.id) != null;
      final i = servers.indexWhere((x) => x.id == s.id);
      if (i >= 0) {
        servers[i] = s;
      } else {
        servers.add(s);
      }
      final sec = ServerSecrets.fromJson(j);
      if (!sec.isEmpty) await secrets.write('server.${s.id}', jsonEncode(sec.toJson()));
      final hk = j['hostKey'];
      if (hk is Map && hk['fingerprint'] is String && knownHost(s.host, s.port) == null) {
        knownHosts[_hostKey(s.host, s.port)] = KnownHost((hk['type'] as String?) ?? '', hk['fingerprint'] as String);
      }
      if (exists) {
        updated++;
      } else {
        added++;
      }
    }
    final snips = payload['snippets'];
    if (snips is List) {
      for (final raw in snips) {
        final m = (raw as Map).cast<String, dynamic>();
        final name = (m['name'] as String?) ?? '';
        final command = (m['command'] as String?) ?? '';
        if (command.isNotEmpty && !snippets.any((x) => x.command == command)) snippets.add(Snippet(name, command));
      }
    }
    await save();
    return (added: added, updated: updated);
  }

  List<String> groups() {
    final out = <String>{};
    for (final s in servers) {
      if (s.group.isNotEmpty) out.add(s.group);
    }
    return out.toList()..sort((a, b) => a.toLowerCase().compareTo(b.toLowerCase()));
  }

  // ---- computers -------------------------------------------------------------

  Future<void> saveComputer(Computer c) async {
    final i = computers.indexWhere((x) => x.id == c.id);
    if (i >= 0) {
      computers[i] = c;
    } else {
      computers.add(c);
    }
    await save();
  }

  Future<void> forgetComputer(String id) async {
    computers.removeWhere((c) => c.id == id);
    for (final s in servers) {
      if (s.jumpId == id) s.jumpId = '';
    }
    history.remove(id);
    await save();
  }

  /// This phone's own SSH key, created the first time it is needed.
  Future<SSHKeyPair> phoneKey() async {
    var pem = await secrets.read('phone.key');
    if (pem == null || pem.isEmpty) {
      pem = generatePhoneKey(comment: 'hostdeck-phone');
      await secrets.write('phone.key', pem);
    }
    return parsePrivateKey(pem).first;
  }

  // ---- host keys ---------------------------------------------------------------

  String _hostKey(String host, int port) => port == 22 ? host : '[$host]:$port';

  @override
  KnownHost? knownHost(String host, int port) => knownHosts[_hostKey(host, port)];

  @override
  void trustHost(String host, int port, KnownHost key) {
    knownHosts[_hostKey(host, port)] = key;
    save();
  }

  // ---- history -----------------------------------------------------------------

  List<String> historyFor(String id) => history[id] ?? const [];

  Future<void> addHistory(String id, String command) async {
    final list = [command, ...historyFor(id).where((c) => c != command)];
    history[id] = list.take(_historyLimit).toList();
    await save();
  }

  Future<void> setPhoneName(String name) async {
    phoneName = name.trim().isEmpty ? 'Android phone' : name.trim();
    await save();
  }
}
