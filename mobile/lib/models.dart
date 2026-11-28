// Data kept on the phone. Secrets (passwords, keys, passphrases) live in
// [ServerSecrets] and are stored separately in Android's secure storage.

enum AuthType { password, key, interactive }

AuthType authFromString(String? v) {
  switch (v) {
    case 'key':
      return AuthType.key;
    case 'interactive':
      return AuthType.interactive;
    default:
      return AuthType.password;
  }
}

/// Something you can connect to: one of your servers or a paired computer.
abstract class Target {
  String get id;
  String get name;
  String get subtitle;
  bool get isComputer;

  /// 'linux', 'darwin', 'win32' for computers; null (unknown, usually Linux) for servers.
  String? get os;
}

class Server implements Target {
  Server({
    required this.id,
    required this.name,
    this.group = '',
    required this.host,
    this.port = 22,
    this.username = 'root',
    this.auth = AuthType.password,
    this.askPassword = false,
    this.jumpId = '',
    this.keepAlive = 30,
    this.startDir = '',
    this.notes = '',
    this.legacyAlgorithms = false,
    this.lastUsedAt,
  });

  @override
  final String id;
  @override
  String name;
  String group;
  String host;
  int port;
  String username;
  AuthType auth;
  bool askPassword;
  String jumpId;
  int keepAlive;
  String startDir;
  String notes;
  bool legacyAlgorithms;
  int? lastUsedAt;

  @override
  bool get isComputer => false;
  @override
  String? get os => null;
  @override
  String get subtitle => '$username@$host${port == 22 ? '' : ':$port'}';

  Map<String, dynamic> toJson() => {
        'id': id,
        'name': name,
        'group': group,
        'host': host,
        'port': port,
        'username': username,
        'auth': auth.name,
        'askPassword': askPassword,
        'jumpId': jumpId,
        'keepAlive': keepAlive,
        'startDir': startDir,
        'notes': notes,
        'legacyAlgorithms': legacyAlgorithms,
        if (lastUsedAt != null) 'lastUsedAt': lastUsedAt,
      };

  factory Server.fromJson(Map<String, dynamic> j) => Server(
        id: j['id'] as String,
        name: (j['name'] as String?)?.trim().isNotEmpty == true ? j['name'] as String : j['host'] as String,
        group: (j['group'] as String?) ?? '',
        host: j['host'] as String,
        port: (j['port'] as num?)?.toInt() ?? 22,
        username: (j['username'] as String?)?.isNotEmpty == true ? j['username'] as String : 'root',
        auth: authFromString(j['auth'] as String?),
        askPassword: j['askPassword'] == true,
        jumpId: (j['jumpId'] as String?) ?? '',
        keepAlive: (j['keepAlive'] as num?)?.toInt() ?? 30,
        startDir: (j['startDir'] as String?) ?? '',
        notes: (j['notes'] as String?) ?? '',
        legacyAlgorithms: j['legacyAlgorithms'] == true,
        lastUsedAt: (j['lastUsedAt'] as num?)?.toInt(),
      );
}

class ServerSecrets {
  const ServerSecrets({this.password = '', this.keyText = '', this.passphrase = ''});

  final String password;
  final String keyText;
  final String passphrase;

  bool get isEmpty => password.isEmpty && keyText.isEmpty && passphrase.isEmpty;

  Map<String, dynamic> toJson() => {'password': password, 'keyText': keyText, 'passphrase': passphrase};

  factory ServerSecrets.fromJson(Map<String, dynamic> j) => ServerSecrets(
        password: (j['password'] as String?) ?? '',
        keyText: (j['keyText'] as String?) ?? '',
        passphrase: (j['passphrase'] as String?) ?? '',
      );
}

/// The way to reach a paired computer from outside its network: through one
/// of the user's servers, where Hostdeck keeps a tunnel open.
class Relay {
  const Relay({required this.host, required this.port, required this.username, this.hostKey, required this.tunnelPort});

  final String host;
  final int port;
  final String username;
  final String? hostKey; // SHA256:... fingerprint of the server's host key
  final int tunnelPort;

  Map<String, dynamic> toJson() => {'host': host, 'port': port, 'username': username, 'hostKey': hostKey, 'tunnelPort': tunnelPort};

  static Relay? fromJson(Object? v) {
    if (v is! Map) return null;
    final j = v.cast<String, dynamic>();
    final host = j['host'] as String?;
    final tunnel = (j['tunnelPort'] as num?)?.toInt();
    if (host == null || tunnel == null) return null;
    return Relay(
      host: host,
      port: (j['port'] as num?)?.toInt() ?? 22,
      username: (j['username'] as String?) ?? 'root',
      hostKey: j['hostKey'] as String?,
      tunnelPort: tunnel,
    );
  }
}

/// A computer running Hostdeck with phone access, paired with this phone.
class Computer implements Target {
  Computer({
    required this.id,
    required this.name,
    required this.hostKey,
    required this.addresses,
    required this.port,
    this.os,
    this.user = '',
    this.home = '',
    this.lanEnabled = true,
    this.relay,
    this.deviceId,
    this.pairedAt,
  });

  /// The computer's agent id (stable across restarts).
  @override
  final String id;
  @override
  String name;
  @override
  String? os;
  String user;
  String home;

  /// SHA256 fingerprint of the computer's own key, pinned at pairing.
  final String hostKey;
  List<String> addresses;
  int port;
  bool lanEnabled;
  Relay? relay;
  String? deviceId;
  int? pairedAt;

  @override
  bool get isComputer => true;

  String get osLabel => switch (os) {
        'win32' => 'Windows',
        'darwin' => 'macOS',
        'linux' => 'Linux',
        _ => 'Computer',
      };

  @override
  String get subtitle => user.isEmpty ? osLabel : '$osLabel · $user';

  bool get isWindows => os == 'win32';

  /// Update from the computer's `hostdeck:info` answer.
  void applyInfo(Map<String, dynamic> info) {
    name = (info['name'] as String?) ?? name;
    os = (info['os'] as String?) ?? os;
    user = (info['user'] as String?) ?? user;
    home = (info['home'] as String?) ?? home;
    deviceId = (info['deviceId'] as String?) ?? deviceId;
    final lan = info['lan'];
    if (lan is Map) {
      final list = (lan['addresses'] as List?)?.whereType<String>().toList();
      if (list != null && list.isNotEmpty) addresses = list;
      port = (lan['port'] as num?)?.toInt() ?? port;
      lanEnabled = lan['enabled'] != false;
    }
    relay = Relay.fromJson(info['relay']);
  }

  Map<String, dynamic> toJson() => {
        'id': id,
        'name': name,
        'os': os,
        'user': user,
        'home': home,
        'hostKey': hostKey,
        'addresses': addresses,
        'port': port,
        'lanEnabled': lanEnabled,
        'relay': relay?.toJson(),
        'deviceId': deviceId,
        'pairedAt': pairedAt,
      };

  factory Computer.fromJson(Map<String, dynamic> j) => Computer(
        id: j['id'] as String,
        name: (j['name'] as String?) ?? 'Computer',
        os: j['os'] as String?,
        user: (j['user'] as String?) ?? '',
        home: (j['home'] as String?) ?? '',
        hostKey: j['hostKey'] as String,
        addresses: ((j['addresses'] as List?) ?? const []).whereType<String>().toList(),
        port: (j['port'] as num?)?.toInt() ?? 47022,
        lanEnabled: j['lanEnabled'] != false,
        relay: Relay.fromJson(j['relay']),
        deviceId: j['deviceId'] as String?,
        pairedAt: (j['pairedAt'] as num?)?.toInt(),
      );
}

class KnownHost {
  const KnownHost(this.type, this.fingerprint);
  final String type;
  final String fingerprint;

  Map<String, dynamic> toJson() => {'type': type, 'fingerprint': fingerprint};
}
