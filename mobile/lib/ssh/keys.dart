import 'dart:convert';
import 'dart:typed_data';

import 'package:dartssh2/dartssh2.dart';
import 'package:pinenacl/ed25519.dart' as ed;

/// A new Ed25519 key for this phone, as an OpenSSH private key (PEM text).
String generatePhoneKey({String comment = 'hostdeck-phone'}) {
  final signing = ed.SigningKey.generate();
  final pair = OpenSSHEd25519KeyPair(
    Uint8List.fromList(signing.verifyKey.asTypedList),
    Uint8List.fromList(signing.asTypedList),
    comment,
  );
  return pair.toPem();
}

/// Parse a private key. Throws [KeyNeedsPassphrase] when it is encrypted and
/// no (or a wrong) passphrase was given.
List<SSHKeyPair> parsePrivateKey(String pem, [String? passphrase]) {
  final text = pem.trim();
  if (text.isEmpty) throw const FormatException('No private key.');
  final encrypted = SSHKeyPair.isEncryptedPem(text);
  if (encrypted && (passphrase == null || passphrase.isEmpty)) throw const KeyNeedsPassphrase(false);
  try {
    return SSHKeyPair.fromPem(text, encrypted ? passphrase : null);
  } on SSHKeyDecryptError {
    throw const KeyNeedsPassphrase(true);
  } on ArgumentError catch (e) {
    if (encrypted) throw const KeyNeedsPassphrase(true);
    throw FormatException('This private key could not be read: ${e.message}');
  } on StateError catch (e) {
    if (encrypted) throw const KeyNeedsPassphrase(true);
    throw FormatException('This private key could not be read: ${e.message}');
  } on SSHKeyDecodeError catch (e) {
    throw FormatException('This private key could not be read: ${e.message}');
  } on UnsupportedError catch (e) {
    throw FormatException(e.message ?? 'This kind of private key is not supported.');
  }
}

class KeyNeedsPassphrase implements Exception {
  const KeyNeedsPassphrase(this.wrong);
  final bool wrong;
  @override
  String toString() => wrong ? 'Wrong passphrase for the private key.' : 'The private key needs its passphrase.';
}

/// `ssh-ed25519 AAAA… comment`, as in authorized_keys.
String publicKeyLine(SSHKeyPair key, {String comment = ''}) {
  final blob = key.toPublicKey().encode();
  final line = '${key.name} ${base64.encode(blob)}';
  return comment.isEmpty ? line : '$line $comment';
}
