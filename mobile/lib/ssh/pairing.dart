import 'dart:convert';

/// What the QR code on the computer carries (see src/main/agent on desktop).
class PairPayload {
  const PairPayload({
    required this.id,
    required this.name,
    required this.os,
    required this.addresses,
    required this.port,
    required this.hostKey,
    required this.token,
  });

  final String id;
  final String name;
  final String os;
  final List<String> addresses;
  final int port;
  final String hostKey;
  final String token;

  /// Parse `hostdeck://pair?d=<base64url JSON>`. Throws [FormatException].
  static PairPayload parse(String link) {
    final text = link.trim();
    final uri = Uri.tryParse(text);
    if (uri == null || uri.scheme != 'hostdeck' || uri.host != 'pair') {
      throw const FormatException('This is not a Hostdeck pairing code. Open Phone access in Hostdeck on your computer and choose “Pair a phone”.');
    }
    final d = uri.queryParameters['d'];
    if (d == null || d.isEmpty) throw const FormatException('The pairing code is incomplete.');
    final Map<String, dynamic> j;
    try {
      j = jsonDecode(utf8.decode(base64Url.decode(base64Url.normalize(d)))) as Map<String, dynamic>;
    } catch (_) {
      throw const FormatException('The pairing code could not be read.');
    }
    if (j['v'] != 1) throw const FormatException('This pairing code is from a newer Hostdeck. Update the app on your phone.');
    final hostKey = j['k'] as String?;
    final token = j['t'] as String?;
    final port = (j['p'] as num?)?.toInt();
    if (hostKey == null || !hostKey.startsWith('SHA256:') || token == null || port == null) {
      throw const FormatException('The pairing code is incomplete.');
    }
    return PairPayload(
      id: (j['id'] as String?) ?? '',
      name: (j['n'] as String?) ?? 'Computer',
      os: (j['os'] as String?) ?? '',
      addresses: ((j['a'] as List?) ?? const []).whereType<String>().toList(),
      port: port,
      hostKey: hostKey,
      token: token,
    );
  }
}
