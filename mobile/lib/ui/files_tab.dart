import 'dart:convert';
import 'dart:io';

import 'package:dartssh2/dartssh2.dart';
import 'package:file_picker/file_picker.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';

import '../models.dart';
import '../ssh/connector.dart';
import '../ssh/health.dart';
import 'editor_screen.dart';
import 'prompts.dart';
import 'scope.dart';
import 'theme.dart';

const maxEditBytes = 2 * 1024 * 1024;
const maxDownloadBytes = 200 * 1024 * 1024;

String joinPath(String dir, String name) => dir.endsWith('/') ? '$dir$name' : '$dir/$name';

String parentOf(String path) {
  if (path == '/' || path.isEmpty) return '/';
  final trimmed = path.endsWith('/') ? path.substring(0, path.length - 1) : path;
  final i = trimmed.lastIndexOf('/');
  if (i <= 0) return '/';
  return trimmed.substring(0, i);
}

String baseName(String path) {
  final trimmed = path.endsWith('/') && path.length > 1 ? path.substring(0, path.length - 1) : path;
  return trimmed.substring(trimmed.lastIndexOf('/') + 1);
}

class FileEntry {
  FileEntry(this.name, this.path, this.attrs);
  final String name;
  final String path;
  final SftpFileAttrs attrs;
  bool get isDir => attrs.isDirectory;
  bool get isLink => attrs.isSymbolicLink;
  int get size => attrs.size ?? 0;
}

class FilesTab extends StatefulWidget {
  const FilesTab({super.key, required this.target});
  final Target target;

  @override
  State<FilesTab> createState() => _FilesTabState();
}

class _FilesTabState extends State<FilesTab> with AutomaticKeepAliveClientMixin {
  String? _dir;
  List<FileEntry> _entries = const [];
  bool _loading = false;
  String? _error;
  final _filter = TextEditingController();
  bool _filtering = false;
  String? _busy; // upload/download progress text
  double? _progress;

  @override
  bool get wantKeepAlive => true;

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addPostFrameCallback((_) => _load());
  }

  @override
  void dispose() {
    _filter.dispose();
    super.dispose();
  }

  Future<SftpClient> _sftp() async {
    final live = await AppScope.of(context).sessions.connect(widget.target);
    return live.sftp();
  }

  Future<void> _load([String? dir]) async {
    setState(() {
      _loading = true;
      _error = null;
    });
    try {
      final sftp = await _sftp();
      var target = dir ?? _dir;
      if (target == null) {
        final t = widget.target;
        target = t is Server && t.startDir.isNotEmpty ? t.startDir : await sftp.absolute('.');
      }
      final names = await sftp.listdir(target);
      final list = names
          .where((n) => n.filename != '.' && n.filename != '..')
          .map((n) => FileEntry(n.filename, joinPath(target!, n.filename), n.attr))
          .toList()
        ..sort((a, b) {
          if (a.isDir != b.isDir) return a.isDir ? -1 : 1;
          return a.name.toLowerCase().compareTo(b.name.toLowerCase());
        });
      if (!mounted) return;
      setState(() {
        _dir = target;
        _entries = list;
        _loading = false;
      });
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _loading = false;
        _error = describeError(e);
      });
    }
  }

  Future<void> _openEntry(FileEntry e) async {
    if (e.isDir) {
      _filter.clear();
      return _load(e.path);
    }
    if (e.isLink) {
      // Follow links to folders.
      try {
        final st = await (await _sftp()).stat(e.path);
        if (st.isDirectory) {
          await _load(e.path);
          return;
        }
      } catch (_) {}
    }
    if (e.size > maxEditBytes) {
      if (mounted) showMessage(context, '${e.name} is too big to edit here (${formatBytes(e.size)}). Download it instead.');
      return;
    }
    try {
      final sftp = await _sftp();
      final f = await sftp.open(e.path);
      final bytes = await f.readBytes();
      await f.close();
      if (bytes.take(8000).contains(0)) {
        if (mounted) showMessage(context, '${e.name} is not a text file. Download it instead.');
        return;
      }
      if (!mounted) return;
      final saved = await Navigator.of(context).push<bool>(MaterialPageRoute(
        builder: (_) => EditorScreen(
          target: widget.target,
          path: e.path,
          text: utf8.decode(bytes, allowMalformed: true),
          modifiedAt: e.attrs.modifyTime,
        ),
      ));
      if (saved == true) _load();
    } catch (err) {
      if (mounted) showMessage(context, describeError(err), error: true);
    }
  }

  Future<void> _upload() async {
    final picked = await FilePicker.pickFiles(allowMultiple: true, dialogTitle: 'Upload to $_dir');
    if (picked == null || _dir == null) return;
    final dir = _dir!;
    try {
      final sftp = await _sftp();
      for (final pf in picked.files) {
        final path = pf.path;
        if (path == null) continue;
        final local = File(path);
        final total = await local.length();
        setState(() {
          _busy = 'Uploading ${pf.name}';
          _progress = 0;
        });
        final remote = await sftp.open(
          joinPath(dir, pf.name),
          mode: SftpFileOpenMode.create | SftpFileOpenMode.truncate | SftpFileOpenMode.write,
        );
        await remote.write(
          local.openRead().map((chunk) => chunk is Uint8List ? chunk : Uint8List.fromList(chunk)),
          onProgress: (n) {
            if (mounted && total > 0) setState(() => _progress = n / total);
          },
        ).done;
        await remote.close();
      }
      if (mounted) showMessage(context, picked.files.length == 1 ? 'Uploaded ${picked.files.first.name}.' : 'Uploaded ${picked.files.length} files.');
    } catch (e) {
      if (mounted) showMessage(context, 'Upload failed: ${describeError(e)}', error: true);
    } finally {
      if (mounted) {
        setState(() {
          _busy = null;
          _progress = null;
        });
      }
      _load();
    }
  }

  Future<void> _download(FileEntry e) async {
    if (e.size > maxDownloadBytes) {
      showMessage(context, '${e.name} is larger than ${formatBytes(maxDownloadBytes)}. Use the desktop app for big files.', error: true);
      return;
    }
    setState(() {
      _busy = 'Downloading ${e.name}';
      _progress = null;
    });
    try {
      final sftp = await _sftp();
      final f = await sftp.open(e.path);
      final bytes = await f.readBytes();
      await f.close();
      if (mounted) setState(() => _busy = null);
      final saved = await FilePicker.saveFile(dialogTitle: 'Save ${e.name}', fileName: e.name, bytes: bytes);
      if (saved != null && mounted) showMessage(context, 'Saved ${e.name}.');
    } catch (err) {
      if (mounted) showMessage(context, 'Download failed: ${describeError(err)}', error: true);
    } finally {
      if (mounted) setState(() => _busy = null);
    }
  }

  Future<void> _rename(FileEntry e) async {
    final name = await askText(context, title: 'Rename', label: 'New name', initial: e.name, action: 'Rename', mono: true);
    if (name == null || name.trim().isEmpty || name.trim() == e.name) return;
    try {
      await (await _sftp()).rename(e.path, joinPath(_dir!, name.trim()));
      _load();
    } catch (err) {
      if (mounted) showMessage(context, describeError(err), error: true);
    }
  }

  Future<void> _removeTree(SftpClient sftp, String path) async {
    for (final n in await sftp.listdir(path)) {
      if (n.filename == '.' || n.filename == '..') continue;
      final p = joinPath(path, n.filename);
      if (n.attr.isDirectory) {
        await _removeTree(sftp, p);
      } else {
        await sftp.remove(p);
      }
    }
    await sftp.rmdir(path);
  }

  Future<void> _delete(FileEntry e) async {
    final ok = await confirm(
      context,
      title: 'Delete ${e.name}?',
      text: e.isDir ? 'The folder and everything in it are deleted on ${widget.target.name}. This cannot be undone.' : 'It is deleted on ${widget.target.name}. This cannot be undone.',
      action: 'Delete',
      danger: true,
    );
    if (!ok) return;
    try {
      final sftp = await _sftp();
      if (e.isDir) {
        await _removeTree(sftp, e.path);
      } else {
        await sftp.remove(e.path);
      }
      _load();
    } catch (err) {
      if (mounted) showMessage(context, describeError(err), error: true);
    }
  }

  Future<void> _newFolder() async {
    final name = await askText(context, title: 'New folder', label: 'Name', action: 'Create', mono: true);
    if (name == null || name.trim().isEmpty) return;
    try {
      await (await _sftp()).mkdir(joinPath(_dir!, name.trim()));
      _load();
    } catch (err) {
      if (mounted) showMessage(context, describeError(err), error: true);
    }
  }

  Future<void> _goTo() async {
    final p = await askText(context, title: 'Go to folder', label: 'Path', initial: _dir ?? '', action: 'Open', mono: true);
    if (p != null && p.trim().isNotEmpty) _load(p.trim());
  }

  Future<void> _itemMenu(FileEntry e) async {
    final choice = await showModalBottomSheet<String>(
      context: context,
      showDragHandle: true,
      builder: (ctx) => SafeArea(
        child: Column(mainAxisSize: MainAxisSize.min, children: [
          Padding(
            padding: const EdgeInsets.fromLTRB(20, 0, 20, 8),
            child: Text(e.name, maxLines: 1, overflow: TextOverflow.ellipsis, style: Hd.monoStyle(ctx, size: 14, weight: FontWeight.w600)),
          ),
          if (!e.isDir) ListTile(leading: const Icon(Icons.edit_note), title: const Text('Open in editor'), onTap: () => Navigator.of(ctx).pop('open')),
          if (!e.isDir) ListTile(leading: const Icon(Icons.download_outlined), title: const Text('Download'), onTap: () => Navigator.of(ctx).pop('download')),
          ListTile(leading: const Icon(Icons.drive_file_rename_outline), title: const Text('Rename'), onTap: () => Navigator.of(ctx).pop('rename')),
          ListTile(leading: const Icon(Icons.link), title: const Text('Copy path'), onTap: () => Navigator.of(ctx).pop('path')),
          ListTile(leading: Icon(Icons.delete_outline, color: Hd.bad(ctx)), title: Text('Delete', style: TextStyle(color: Hd.bad(ctx))), onTap: () => Navigator.of(ctx).pop('delete')),
          const SizedBox(height: 8),
        ]),
      ),
    );
    if (!mounted || choice == null) return;
    switch (choice) {
      case 'open':
        await _openEntry(e);
      case 'download':
        await _download(e);
      case 'rename':
        await _rename(e);
      case 'path':
        await Clipboard.setData(ClipboardData(text: e.path));
        if (mounted) showMessage(context, 'Path copied.');
      case 'delete':
        await _delete(e);
    }
  }

  @override
  Widget build(BuildContext context) {
    super.build(context);
    final c = Theme.of(context).colorScheme;
    final q = _filter.text.trim().toLowerCase();
    final shown = q.isEmpty ? _entries : _entries.where((e) => e.name.toLowerCase().contains(q)).toList();
    final atRoot = _dir == null || _dir == '/';
    return Column(children: [
      Container(
        decoration: BoxDecoration(border: Border(bottom: BorderSide(color: Hd.line(context)))),
        padding: const EdgeInsets.fromLTRB(4, 4, 4, 4),
        child: Row(children: [
          IconButton(tooltip: 'Up', onPressed: atRoot ? null : () => _load(parentOf(_dir!)), icon: const Icon(Icons.arrow_upward)),
          Expanded(
            child: _filtering
                ? TextField(
                    controller: _filter,
                    autofocus: true,
                    autocorrect: false,
                    decoration: const InputDecoration(hintText: 'Filter this folder', border: InputBorder.none, isDense: true),
                    onChanged: (_) => setState(() {}),
                  )
                : InkWell(
                    onTap: _goTo,
                    borderRadius: BorderRadius.circular(6),
                    child: Padding(
                      padding: const EdgeInsets.symmetric(vertical: 10, horizontal: 4),
                      child: Text(
                        _dir ?? '…',
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                        textDirection: TextDirection.rtl,
                        style: Hd.monoStyle(context, size: 13),
                      ),
                    ),
                  ),
          ),
          IconButton(
            tooltip: _filtering ? 'Close filter' : 'Filter',
            onPressed: () => setState(() {
              _filtering = !_filtering;
              if (!_filtering) _filter.clear();
            }),
            icon: Icon(_filtering ? Icons.close : Icons.search),
          ),
          PopupMenuButton<String>(
            tooltip: 'More',
            onSelected: (v) {
              switch (v) {
                case 'upload':
                  _upload();
                case 'folder':
                  _newFolder();
                case 'refresh':
                  _load();
                case 'goto':
                  _goTo();
              }
            },
            itemBuilder: (_) => const [
              PopupMenuItem(value: 'upload', child: ListTile(leading: Icon(Icons.upload_outlined), title: Text('Upload files'), contentPadding: EdgeInsets.zero)),
              PopupMenuItem(value: 'folder', child: ListTile(leading: Icon(Icons.create_new_folder_outlined), title: Text('New folder'), contentPadding: EdgeInsets.zero)),
              PopupMenuItem(value: 'goto', child: ListTile(leading: Icon(Icons.drive_folder_upload_outlined), title: Text('Go to folder'), contentPadding: EdgeInsets.zero)),
              PopupMenuItem(value: 'refresh', child: ListTile(leading: Icon(Icons.refresh), title: Text('Refresh'), contentPadding: EdgeInsets.zero)),
            ],
          ),
        ]),
      ),
      if (_busy != null)
        Padding(
          padding: const EdgeInsets.fromLTRB(16, 8, 16, 4),
          child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
            Text(_busy!, style: TextStyle(fontSize: 13, color: Hd.muted(context))),
            const SizedBox(height: 6),
            LinearProgressIndicator(value: _progress),
          ]),
        ),
      if (_loading && _entries.isEmpty) const LinearProgressIndicator(minHeight: 2),
      Expanded(
        child: _error != null
            ? Center(
                child: Padding(
                  padding: const EdgeInsets.all(28),
                  child: Column(mainAxisSize: MainAxisSize.min, children: [
                    Text(_error!, textAlign: TextAlign.center, style: TextStyle(color: Hd.bad(context))),
                    const SizedBox(height: 12),
                    OutlinedButton(onPressed: () => _load(), child: const Text('Try again')),
                  ]),
                ),
              )
            : RefreshIndicator(
                onRefresh: () => _load(),
                child: ListView.builder(
                  physics: const AlwaysScrollableScrollPhysics(),
                  padding: const EdgeInsets.only(bottom: 90),
                  itemCount: shown.isEmpty ? 1 : shown.length,
                  itemBuilder: (context, i) {
                    if (shown.isEmpty) {
                      return Padding(
                        padding: const EdgeInsets.all(32),
                        child: Text(_loading ? '' : q.isEmpty ? 'This folder is empty.' : 'Nothing here matches “${_filter.text}”.', textAlign: TextAlign.center, style: TextStyle(color: Hd.muted(context))),
                      );
                    }
                    final e = shown[i];
                    final mtime = e.attrs.modifyTime;
                    final when = mtime == null ? '' : _date(DateTime.fromMillisecondsSinceEpoch(mtime * 1000));
                    return ListTile(
                      dense: true,
                      visualDensity: const VisualDensity(vertical: -1),
                      leading: Icon(
                        e.isDir ? Icons.folder : e.isLink ? Icons.shortcut : _iconFor(e.name),
                        color: e.isDir ? c.primary : Hd.muted(context),
                      ),
                      title: Text(e.name, maxLines: 1, overflow: TextOverflow.ellipsis, style: Hd.monoStyle(context, size: 14)),
                      subtitle: Text(e.isDir ? when : '${formatBytes(e.size)}  ·  $when', style: TextStyle(fontSize: 12, color: Hd.muted(context))),
                      onTap: () => _openEntry(e),
                      onLongPress: () => _itemMenu(e),
                      trailing: IconButton(icon: Icon(Icons.more_vert, size: 20, color: Hd.muted(context)), onPressed: () => _itemMenu(e)),
                    );
                  },
                ),
              ),
      ),
    ]);
  }

  IconData _iconFor(String name) {
    final n = name.toLowerCase();
    if (RegExp(r'\.(png|jpe?g|gif|webp|svg|ico)$').hasMatch(n)) return Icons.image_outlined;
    if (RegExp(r'\.(zip|tar|gz|tgz|xz|bz2|7z|rar)$').hasMatch(n)) return Icons.archive_outlined;
    if (RegExp(r'\.(log)$').hasMatch(n)) return Icons.receipt_long_outlined;
    if (RegExp(r'\.(sh|py|js|ts|rb|go|php|rs|java|c|cpp|h)$').hasMatch(n)) return Icons.code;
    return Icons.description_outlined;
  }

  String _date(DateTime d) {
    final now = DateTime.now();
    String two(int n) => n.toString().padLeft(2, '0');
    if (d.year == now.year && d.month == now.month && d.day == now.day) return 'Today ${two(d.hour)}:${two(d.minute)}';
    return '${d.year}-${two(d.month)}-${two(d.day)} ${two(d.hour)}:${two(d.minute)}';
  }
}
