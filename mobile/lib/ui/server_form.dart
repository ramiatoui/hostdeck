import 'dart:convert';

import 'package:file_picker/file_picker.dart';
import 'package:flutter/material.dart';

import '../models.dart';
import '../ssh/keys.dart';
import '../store.dart';
import 'scope.dart';
import 'theme.dart';

/// Add or edit a server.
class ServerForm extends StatefulWidget {
  const ServerForm({super.key, this.server, this.duplicate = false});

  final Server? server;
  final bool duplicate;

  @override
  State<ServerForm> createState() => _ServerFormState();
}

class _ServerFormState extends State<ServerForm> {
  final _form = GlobalKey<FormState>();
  final _name = TextEditingController();
  final _group = TextEditingController();
  final _host = TextEditingController();
  final _port = TextEditingController(text: '22');
  final _user = TextEditingController(text: 'root');
  final _password = TextEditingController();
  final _key = TextEditingController();
  final _passphrase = TextEditingController();
  final _startDir = TextEditingController();
  final _keepAlive = TextEditingController(text: '30');
  AuthType _auth = AuthType.password;
  bool _askPassword = false;
  bool _legacy = false;
  String _jumpId = '';
  bool _hadSecrets = false;
  bool _showAdvanced = false;
  bool _saving = false;

  bool get _editing => widget.server != null && !widget.duplicate;

  @override
  void initState() {
    super.initState();
    final s = widget.server;
    if (s != null) {
      _name.text = widget.duplicate ? '${s.name} (copy)' : s.name;
      _group.text = s.group;
      _host.text = s.host;
      _port.text = '${s.port}';
      _user.text = s.username;
      _startDir.text = s.startDir;
      _keepAlive.text = '${s.keepAlive}';
      _auth = s.auth;
      _askPassword = s.askPassword;
      _legacy = s.legacyAlgorithms;
      _jumpId = s.jumpId;
      _showAdvanced = s.jumpId.isNotEmpty || s.legacyAlgorithms;
    }
  }

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    final s = widget.server;
    if (s != null && !_hadSecrets) {
      _hadSecrets = true;
      AppScope.of(context).store.secretsFor(s.id).then((sec) {
        if (!mounted) return;
        setState(() {
          _password.text = sec.password;
          _key.text = sec.keyText;
          _passphrase.text = sec.passphrase;
        });
      });
    }
  }

  @override
  void dispose() {
    for (final c in [_name, _group, _host, _port, _user, _password, _key, _passphrase, _startDir, _keepAlive]) {
      c.dispose();
    }
    super.dispose();
  }

  Future<void> _loadKeyFile() async {
    final picked = await FilePicker.pickFile(dialogTitle: 'Private key file');
    if (picked == null) return;
    try {
      if (await picked.length() > 64 * 1024) {
        if (mounted) showMessage(context, 'That file is too big to be a private key.', error: true);
        return;
      }
      final text = utf8.decode(await picked.readAsBytes(), allowMalformed: true);
      if (!text.contains('PRIVATE KEY')) {
        if (mounted) showMessage(context, 'That file is not a private key. Pick the file without .pub (for example id_ed25519).', error: true);
        return;
      }
      setState(() => _key.text = text.trim());
    } catch (e) {
      if (mounted) showMessage(context, 'Could not read the file: $e', error: true);
    }
  }

  String? _validateKey() {
    if (_auth != AuthType.key) return null;
    if (_key.text.trim().isEmpty) return 'Paste the private key or load it from a file.';
    try {
      parsePrivateKey(_key.text, _passphrase.text.isEmpty ? null : _passphrase.text);
    } on KeyNeedsPassphrase catch (e) {
      if (e.wrong) return 'The passphrase does not unlock this key.';
      return null; // asked when connecting
    } on FormatException catch (e) {
      return e.message;
    } catch (e) {
      return 'This private key could not be read.';
    }
    return null;
  }

  Future<void> _save() async {
    if (!_form.currentState!.validate()) return;
    final keyError = _validateKey();
    if (keyError != null) {
      showMessage(context, keyError, error: true);
      return;
    }
    setState(() => _saving = true);
    final store = AppScope.of(context).store;
    final host = _host.text.trim();
    final server = Server(
      id: _editing ? widget.server!.id : newId(),
      name: _name.text.trim().isEmpty ? host : _name.text.trim(),
      group: _group.text.trim(),
      host: host,
      port: int.tryParse(_port.text.trim()) ?? 22,
      username: _user.text.trim().isEmpty ? 'root' : _user.text.trim(),
      auth: _auth,
      askPassword: _auth == AuthType.password && _askPassword,
      jumpId: _jumpId,
      keepAlive: int.tryParse(_keepAlive.text.trim()) ?? 30,
      startDir: _startDir.text.trim(),
      notes: widget.server?.notes ?? '',
      legacyAlgorithms: _legacy,
      lastUsedAt: _editing ? widget.server!.lastUsedAt : null,
    );
    final secrets = ServerSecrets(
      password: _auth != AuthType.key && !_askPassword ? _password.text : '',
      keyText: _auth == AuthType.key ? _key.text.trim() : '',
      passphrase: _auth == AuthType.key ? _passphrase.text : '',
    );
    await store.saveServer(server, newSecrets: secrets);
    if (!mounted) return;
    AppScope.of(context).sessions.disconnect(server.id); // use the new settings next time
    Navigator.of(context).pop(server);
  }

  @override
  Widget build(BuildContext context) {
    final store = AppScope.of(context).store;
    final jumps = store.servers.where((s) => s.id != widget.server?.id || widget.duplicate).toList();
    final groups = store.groups();
    const gap = SizedBox(height: 14);
    return Scaffold(
      appBar: AppBar(
        title: Text(_editing ? 'Edit server' : 'Add a server'),
        actions: [
          Padding(
            padding: const EdgeInsets.only(right: 8),
            child: FilledButton(onPressed: _saving ? null : _save, child: const Text('Save')),
          ),
        ],
      ),
      body: Form(
        key: _form,
        child: ListView(
          padding: const EdgeInsets.fromLTRB(16, 8, 16, 40),
          children: [
            TextFormField(
              controller: _host,
              autofocus: !_editing,
              keyboardType: TextInputType.url,
              autocorrect: false,
              decoration: fieldDecoration(context, 'Host', hint: '203.0.113.10 or web-1.example.com', mono: true),
              validator: (v) => (v ?? '').trim().isEmpty ? 'Enter the server’s address.' : null,
            ),
            gap,
            Row(children: [
              Expanded(
                flex: 3,
                child: TextFormField(
                  controller: _user,
                  autocorrect: false,
                  decoration: fieldDecoration(context, 'Username', hint: 'ubuntu'),
                ),
              ),
              const SizedBox(width: 12),
              Expanded(
                flex: 2,
                child: TextFormField(
                  controller: _port,
                  keyboardType: TextInputType.number,
                  decoration: fieldDecoration(context, 'Port'),
                  validator: (v) {
                    final n = int.tryParse((v ?? '').trim());
                    return n == null || n < 1 || n > 65535 ? '1 to 65535' : null;
                  },
                ),
              ),
            ]),
            gap,
            TextFormField(controller: _name, decoration: fieldDecoration(context, 'Name', hint: 'Shown in the list; the host if empty')),
            gap,
            Autocomplete<String>(
              initialValue: TextEditingValue(text: _group.text),
              optionsBuilder: (v) => groups.where((g) => g.toLowerCase().contains(v.text.toLowerCase()) && g != v.text),
              onSelected: (v) => _group.text = v,
              fieldViewBuilder: (ctx, controller, focus, submit) {
                controller.addListener(() => _group.text = controller.text);
                return TextField(
                  controller: controller,
                  focusNode: focus,
                  decoration: fieldDecoration(ctx, 'Group', hint: 'For example Scaleway or Production'),
                );
              },
            ),
            const SizedBox(height: 22),
            Text('Sign in with', style: TextStyle(color: Hd.muted(context), fontWeight: FontWeight.w600, fontSize: 13)),
            const SizedBox(height: 8),
            SegmentedButton<AuthType>(
              segments: const [
                ButtonSegment(value: AuthType.password, label: Text('Password')),
                ButtonSegment(value: AuthType.key, label: Text('Key')),
                ButtonSegment(value: AuthType.interactive, label: Text('2FA')),
              ],
              selected: {_auth},
              showSelectedIcon: false,
              onSelectionChanged: (v) => setState(() => _auth = v.first),
            ),
            gap,
            if (_auth == AuthType.password) ...[
              SwitchListTile(
                contentPadding: EdgeInsets.zero,
                title: const Text('Ask for the password every time'),
                value: _askPassword,
                onChanged: (v) => setState(() => _askPassword = v),
              ),
              if (!_askPassword)
                TextFormField(
                  controller: _password,
                  obscureText: true,
                  decoration: fieldDecoration(context, 'Password', helper: 'Kept in Android’s secure storage on this phone.'),
                ),
            ],
            if (_auth == AuthType.interactive)
              Text(
                'For servers that ask for a one-time code or several questions. Hostdeck shows each question when you connect. A saved password below answers the first password question.',
                style: TextStyle(color: Hd.muted(context), height: 1.45),
              ),
            if (_auth == AuthType.interactive) ...[
              gap,
              TextFormField(controller: _password, obscureText: true, decoration: fieldDecoration(context, 'Password (optional)')),
            ],
            if (_auth == AuthType.key) ...[
              TextFormField(
                controller: _key,
                maxLines: 6,
                minLines: 4,
                autocorrect: false,
                enableSuggestions: false,
                style: Hd.monoStyle(context, size: 11.5),
                decoration: fieldDecoration(context, 'Private key', hint: '-----BEGIN OPENSSH PRIVATE KEY-----', mono: true),
              ),
              Align(
                alignment: Alignment.centerLeft,
                child: TextButton.icon(onPressed: _loadKeyFile, icon: const Icon(Icons.file_open_outlined), label: const Text('Load from a file')),
              ),
              TextFormField(
                controller: _passphrase,
                obscureText: true,
                decoration: fieldDecoration(context, 'Passphrase', helper: 'Only if the key has one. Leave empty to be asked when connecting.'),
              ),
            ],
            gap,
            TextFormField(
              controller: _startDir,
              autocorrect: false,
              decoration: fieldDecoration(context, 'App folder',
                  hint: '/srv/myapp', mono: true, helper: 'Where your app lives on the server. Files opens here, commands and the terminal start here, and the Docker tab marks its Compose project.'),
            ),
            const SizedBox(height: 12),
            TextButton.icon(
              onPressed: () => setState(() => _showAdvanced = !_showAdvanced),
              icon: Icon(_showAdvanced ? Icons.expand_less : Icons.expand_more),
              label: const Text('More options'),
              style: TextButton.styleFrom(alignment: Alignment.centerLeft, padding: EdgeInsets.zero),
            ),
            if (_showAdvanced) ...[
              gap,
              DropdownButtonFormField<String>(
                initialValue: jumps.any((s) => s.id == _jumpId) || store.computers.any((c) => c.id == _jumpId) ? _jumpId : '',
                decoration: fieldDecoration(context, 'Jump host',
                    helper: 'Reach this server through another one (like ProxyJump), or through your computer for Vagrant machines and hosts only it can reach.'),
                items: [
                  const DropdownMenuItem(value: '', child: Text('None: connect directly')),
                  for (final c in store.computers) DropdownMenuItem(value: c.id, child: Text('Your computer: ${c.name}', overflow: TextOverflow.ellipsis)),
                  for (final s in jumps) DropdownMenuItem(value: s.id, child: Text(s.name, overflow: TextOverflow.ellipsis)),
                ],
                onChanged: (v) => setState(() => _jumpId = v ?? ''),
              ),
              gap,
              TextFormField(
                controller: _keepAlive,
                keyboardType: TextInputType.number,
                decoration: fieldDecoration(context, 'Keep-alive (seconds)', helper: '0 turns it off.'),
              ),
              SwitchListTile(
                contentPadding: EdgeInsets.zero,
                title: const Text('Allow older algorithms'),
                subtitle: const Text('For old routers and devices. Less secure.'),
                value: _legacy,
                onChanged: (v) => setState(() => _legacy = v),
              ),
            ],
          ],
        ),
      ),
    );
  }
}
