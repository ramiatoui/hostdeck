import 'dart:convert';
import 'dart:typed_data';

import 'package:dartssh2/dartssh2.dart';
import 'package:flutter/material.dart';

import '../models.dart';
import '../ssh/connector.dart';
import 'files_tab.dart';
import 'prompts.dart';
import 'scope.dart';
import 'theme.dart';

/// A plain text editor for files on the server. Saving checks that nobody
/// changed the file on the server in the meantime.
class EditorScreen extends StatefulWidget {
  const EditorScreen({super.key, required this.target, required this.path, required this.text, this.modifiedAt});

  final Target target;
  final String path;
  final String text;
  final int? modifiedAt;

  @override
  State<EditorScreen> createState() => _EditorScreenState();
}

class _EditorScreenState extends State<EditorScreen> {
  late final TextEditingController _text = TextEditingController(text: widget.text);
  late String _saved = widget.text;
  late int? _mtime = widget.modifiedAt;
  bool _saving = false;
  bool _wrap = true;
  final _hScroll = ScrollController();

  bool get _dirty => _text.text != _saved;

  @override
  void initState() {
    super.initState();
    _text.addListener(() => setState(() {}));
  }

  @override
  void dispose() {
    _text.dispose();
    _hScroll.dispose();
    super.dispose();
  }

  Future<void> _save() async {
    setState(() => _saving = true);
    try {
      final live = await AppScope.of(context).sessions.connect(widget.target);
      final sftp = await live.sftp();
      try {
        final st = await sftp.stat(widget.path);
        if (_mtime != null && st.modifyTime != null && st.modifyTime != _mtime && mounted) {
          final overwrite = await confirm(
            context,
            title: 'Changed on the server',
            text: '${baseName(widget.path)} was changed on ${widget.target.name} after you opened it. Save anyway and replace those changes?',
            action: 'Replace',
            danger: true,
          );
          if (!overwrite) return;
        }
      } on SftpStatusError {
        // The file was deleted meanwhile: saving creates it again.
      }
      final content = _text.text;
      final f = await sftp.open(widget.path, mode: SftpFileOpenMode.create | SftpFileOpenMode.truncate | SftpFileOpenMode.write);
      await f.writeBytes(Uint8List.fromList(utf8.encode(content)));
      await f.close();
      try {
        _mtime = (await sftp.stat(widget.path)).modifyTime;
      } catch (_) {}
      _saved = content;
      if (mounted) showMessage(context, 'Saved ${baseName(widget.path)}.');
    } catch (e) {
      if (mounted) showMessage(context, 'Could not save: ${describeError(e)}', error: true);
    } finally {
      if (mounted) setState(() => _saving = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final field = TextField(
      controller: _text,
      maxLines: null,
      expands: _wrap,
      autocorrect: false,
      enableSuggestions: false,
      keyboardType: TextInputType.multiline,
      textAlignVertical: TextAlignVertical.top,
      style: Hd.monoStyle(context, size: 13),
      decoration: const InputDecoration(border: InputBorder.none, contentPadding: EdgeInsets.fromLTRB(14, 12, 14, 80)),
    );
    return PopScope(
      canPop: !_dirty,
      onPopInvokedWithResult: (didPop, _) async {
        if (didPop) return;
        final leave = await confirm(context, title: 'Discard your changes?', text: 'The file on the server stays as it was.', action: 'Discard', danger: true);
        if (leave && context.mounted) Navigator.of(context).pop(false);
      },
      child: Scaffold(
        appBar: AppBar(
          titleSpacing: 0,
          title: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
            Text('${_dirty ? '● ' : ''}${baseName(widget.path)}', maxLines: 1, overflow: TextOverflow.ellipsis),
            Text(parentOf(widget.path), maxLines: 1, overflow: TextOverflow.ellipsis, style: Hd.monoStyle(context, size: 11.5, color: Hd.muted(context))),
          ]),
          actions: [
            IconButton(
              tooltip: _wrap ? 'Don’t wrap lines' : 'Wrap lines',
              onPressed: () => setState(() => _wrap = !_wrap),
              icon: Icon(_wrap ? Icons.wrap_text : Icons.notes),
            ),
            Padding(
              padding: const EdgeInsets.only(right: 8),
              child: FilledButton(
                onPressed: _saving || !_dirty ? null : _save,
                child: _saving ? const SizedBox(width: 16, height: 16, child: CircularProgressIndicator(strokeWidth: 2)) : const Text('Save'),
              ),
            ),
          ],
        ),
        body: Container(
          color: Hd.sunken(context),
          child: _wrap
              ? field
              : SingleChildScrollView(
                  child: SingleChildScrollView(
                    controller: _hScroll,
                    scrollDirection: Axis.horizontal,
                    child: SizedBox(width: 2400, child: field),
                  ),
                ),
        ),
      ),
    );
  }
}
