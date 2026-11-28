// Dialogs for the questions the SSH layer asks: passwords, passphrases,
// keyboard-interactive (2FA) prompts and host key confirmation.
import 'package:dartssh2/dartssh2.dart';
import 'package:flutter/material.dart';

import '../ssh/connector.dart';
import 'theme.dart';

class DialogPrompter implements Prompter {
  DialogPrompter(this.navigatorKey);

  final GlobalKey<NavigatorState> navigatorKey;

  BuildContext? get _context => navigatorKey.currentContext;

  Future<List<String>?> _fields({
    required String title,
    String? text,
    required List<({String label, bool secret})> fields,
    String confirm = 'Sign in',
  }) async {
    final context = _context;
    if (context == null) return null;
    final controllers = [for (final _ in fields) TextEditingController()];
    final result = await showDialog<List<String>>(
      context: context,
      barrierDismissible: false,
      builder: (ctx) => AlertDialog(
        title: Text(title),
        content: SingleChildScrollView(
          child: Column(
            mainAxisSize: MainAxisSize.min,
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              if (text != null && text.isNotEmpty) Padding(padding: const EdgeInsets.only(bottom: 14), child: Text(text)),
              for (var i = 0; i < fields.length; i++)
                Padding(
                  padding: const EdgeInsets.only(bottom: 10),
                  child: TextField(
                    controller: controllers[i],
                    autofocus: i == 0,
                    obscureText: fields[i].secret,
                    autocorrect: false,
                    enableSuggestions: false,
                    decoration: fieldDecoration(ctx, fields[i].label),
                    onSubmitted: i == fields.length - 1 ? (_) => Navigator.of(ctx).pop([for (final c in controllers) c.text]) : null,
                  ),
                ),
            ],
          ),
        ),
        actions: [
          TextButton(onPressed: () => Navigator.of(ctx).pop(), child: const Text('Cancel')),
          FilledButton(onPressed: () => Navigator.of(ctx).pop([for (final c in controllers) c.text]), child: Text(confirm)),
        ],
      ),
    );
    for (final c in controllers) {
      c.dispose();
    }
    return result;
  }

  @override
  Future<String?> password(PromptLabel who) async {
    final r = await _fields(title: 'Password for ${who.name}', text: who.address, fields: [(label: 'Password', secret: true)]);
    return r?.first;
  }

  @override
  Future<String?> passphrase(PromptLabel who, {required bool retry}) async {
    final r = await _fields(
      title: retry ? 'Wrong passphrase' : 'Key passphrase',
      text: 'The private key for ${who.name} is protected with a passphrase.',
      fields: [(label: 'Passphrase', secret: true)],
      confirm: 'Unlock key',
    );
    return r?.first;
  }

  @override
  Future<List<String>?> keyboardInteractive(PromptLabel who, SSHUserInfoRequest request) {
    final text = [request.name, request.instruction].where((s) => s.trim().isNotEmpty).join('\n');
    return _fields(
      title: who.name,
      text: text.isEmpty ? who.address : text,
      fields: [for (final p in request.prompts) (label: p.promptText.trim().replaceAll(RegExp(r':$'), ''), secret: !p.echo)],
      confirm: 'Continue',
    );
  }

  @override
  Future<HostKeyAnswer> hostKey(PromptLabel who, {required String type, required String fingerprint, String? previous}) async {
    final context = _context;
    if (context == null) return HostKeyAnswer.reject;
    final changed = previous != null;
    final answer = await showDialog<HostKeyAnswer>(
      context: context,
      barrierDismissible: false,
      builder: (ctx) => AlertDialog(
        icon: Icon(changed ? Icons.gpp_bad_outlined : Icons.verified_user_outlined, color: changed ? Hd.bad(ctx) : null),
        title: Text(changed ? 'The key of ${who.name} changed' : 'Trust ${who.name}?'),
        content: SingleChildScrollView(
          child: Column(
            mainAxisSize: MainAxisSize.min,
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Text(changed
                  ? 'This server shows a different key than last time. This happens after a reinstall, but it can also mean someone is intercepting the connection. Only continue if you know why it changed.'
                  : 'This is the first connection to ${who.address} from this phone. Check that the fingerprint matches the server’s if you can.'),
              const SizedBox(height: 14),
              Text(type, style: Hd.monoStyle(ctx, size: 12, color: Hd.muted(ctx))),
              SelectableText(fingerprint, style: Hd.monoStyle(ctx, size: 12.5)),
              if (changed) ...[
                const SizedBox(height: 10),
                Text('Before', style: TextStyle(color: Hd.muted(ctx), fontSize: 12)),
                SelectableText(previous ?? '', style: Hd.monoStyle(ctx, size: 12, color: Hd.muted(ctx))),
              ],
            ],
          ),
        ),
        actions: changed
            ? [
                TextButton(onPressed: () => Navigator.of(ctx).pop(HostKeyAnswer.trust), child: Text('Trust new key', style: TextStyle(color: Hd.bad(ctx)))),
                FilledButton(onPressed: () => Navigator.of(ctx).pop(HostKeyAnswer.reject), child: const Text('Don’t connect')),
              ]
            : [
                TextButton(onPressed: () => Navigator.of(ctx).pop(HostKeyAnswer.reject), child: const Text('Cancel')),
                TextButton(onPressed: () => Navigator.of(ctx).pop(HostKeyAnswer.once), child: const Text('Just once')),
                FilledButton(onPressed: () => Navigator.of(ctx).pop(HostKeyAnswer.trust), child: const Text('Trust')),
              ],
      ),
    );
    return answer ?? HostKeyAnswer.reject;
  }
}

Future<bool> confirm(BuildContext context, {required String title, String? text, String action = 'OK', bool danger = false}) async {
  final r = await showDialog<bool>(
    context: context,
    builder: (ctx) => AlertDialog(
      title: Text(title),
      content: text == null ? null : Text(text),
      actions: [
        TextButton(onPressed: () => Navigator.of(ctx).pop(false), child: const Text('Cancel')),
        FilledButton(
          style: danger ? FilledButton.styleFrom(backgroundColor: Hd.bad(ctx), foregroundColor: Colors.white) : null,
          onPressed: () => Navigator.of(ctx).pop(true),
          child: Text(action),
        ),
      ],
    ),
  );
  return r ?? false;
}

Future<String?> askText(BuildContext context, {required String title, String label = '', String initial = '', String action = 'OK', bool mono = false}) async {
  final controller = TextEditingController(text: initial);
  final r = await showDialog<String>(
    context: context,
    builder: (ctx) => AlertDialog(
      title: Text(title),
      content: TextField(
        controller: controller,
        autofocus: true,
        autocorrect: false,
        enableSuggestions: false,
        style: mono ? Hd.monoStyle(ctx, size: 14) : null,
        decoration: fieldDecoration(ctx, label),
        onSubmitted: (v) => Navigator.of(ctx).pop(v),
      ),
      actions: [
        TextButton(onPressed: () => Navigator.of(ctx).pop(), child: const Text('Cancel')),
        FilledButton(onPressed: () => Navigator.of(ctx).pop(controller.text), child: Text(action)),
      ],
    ),
  );
  controller.dispose();
  return r;
}
