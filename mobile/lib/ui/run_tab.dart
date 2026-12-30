import 'dart:async';
import 'dart:convert';

import 'package:dartssh2/dartssh2.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';

import '../models.dart';
import '../ssh/connector.dart';
import '../ssh/sudo.dart';
import 'prompts.dart';
import 'scope.dart';
import 'theme.dart';

/// Same check as the desktop app: commands that can wipe or stop a machine.
final risky = RegExp(
  r'(\brm\s+-[a-z]*r[a-z]*f?\s+/(\s|$|\*))|\bmkfs\b|\bdd\s+.*of=/dev/|\b(shutdown|reboot|poweroff|halt)\b|:\(\)\s*\{|>\s*/dev/sd[a-z]',
  caseSensitive: false,
);

const _linuxQuick = [
  'df -h',
  'free -h',
  'uptime',
  'docker ps',
  'systemctl --failed',
  'journalctl -n 50 --no-pager',
  'ss -tlnp',
  'top -bn1 | head -20',
];
const _macQuick = ['df -h', 'uptime', 'top -l 1 | head -15', 'brew services list', 'docker ps'];
const _windowsQuick = [
  'Get-Volume',
  'Get-Process | Sort-Object CPU -Descending | Select-Object -First 15',
  'Get-Service | Where-Object Status -eq Running',
  'ipconfig',
  'docker ps',
];

String shellQuote(String s) => "'${s.replaceAll("'", "'\\''")}'";

const _maxOutput = 400 * 1024;

class RunResult {
  RunResult(this.command) : started = DateTime.now();

  final String command;
  final DateTime started;
  final out = StringBuffer();
  int? exitCode;
  String? signal;
  Duration? took;
  bool running = true;
  bool truncated = false;
  String? error;
  SSHSession? session;

  void append(String text) {
    out.write(text);
    if (out.length > _maxOutput) {
      final s = out.toString();
      out
        ..clear()
        ..write(s.substring(s.length - (_maxOutput ~/ 2)));
      truncated = true;
    }
  }
}

class RunTab extends StatefulWidget {
  const RunTab({super.key, required this.target, this.initialResults = const []});
  final Target target;

  /// Results to show from the start (screenshot tests).
  final List<RunResult> initialResults;

  @override
  State<RunTab> createState() => _RunTabState();
}

class _RunTabState extends State<RunTab> with AutomaticKeepAliveClientMixin {
  /// sudo passwords by target id, in memory only, until the app closes.
  static final _sudoPasswords = <String, String>{};

  final _command = TextEditingController();
  late final _results = <RunResult>[...widget.initialResults];

  @override
  bool get wantKeepAlive => true;

  @override
  void dispose() {
    for (final r in _results) {
      if (r.running) r.session?.close();
    }
    _command.dispose();
    super.dispose();
  }

  List<String> get _quick {
    final t = widget.target;
    if (t is Computer) {
      if (t.isWindows) return _windowsQuick;
      if (t.os == 'darwin') return _macQuick;
    }
    return _linuxQuick;
  }

  Future<void> _run([String? text]) async {
    final command = (text ?? _command.text).trim();
    if (command.isEmpty) return;
    final scope = AppScope.of(context);
    if (risky.hasMatch(command) &&
        !await confirm(context, title: 'Run this command?', text: 'It looks like it could delete data or stop ${widget.target.name}:\n\n$command', action: 'Run anyway', danger: true)) {
      return;
    }
    final result = RunResult(command);
    setState(() => _results.insert(0, result));
    _command.clear();
    scope.store.addHistory(widget.target.id, command);
    final stopwatch = Stopwatch()..start();
    try {
      final live = await scope.sessions.connect(widget.target);
      final t = widget.target;
      var full = command;
      if (t is Server && t.startDir.isNotEmpty) full = 'cd ${shellQuote(t.startDir)} && $command';
      final sudo = usesSudo.hasMatch(command) && !(t is Computer && t.isWindows);
      var password = sudo ? _sudoPasswords[t.id] : null;
      var wrong = false;
      while (true) {
        final session = await live.client.execute(sudo ? withSudo(full, password: password != null) : full);
        result.session = session;
        if (password != null) session.write(utf8.encode('$password\n'));
        final done = Completer<void>();
        final err = StringBuffer();
        var open = 2;
        void finished() {
          open -= 1;
          if (open == 0 && !done.isCompleted) done.complete();
        }

        session.stdout.cast<List<int>>().transform(const Utf8Decoder(allowMalformed: true)).listen((s) {
          result.append(s);
          if (mounted) setState(() {});
        }, onDone: finished, onError: (_) => finished());
        session.stderr.cast<List<int>>().transform(const Utf8Decoder(allowMalformed: true)).listen((s) {
          if (sudo) err.write(s);
          final shown = sudo ? withoutSudoMark(s) : s;
          if (shown.isNotEmpty) result.append(shown);
          if (mounted) setState(() {});
        }, onDone: finished, onError: (_) => finished());
        await session.done;
        await done.future.timeout(const Duration(seconds: 2), onTimeout: () {});
        final problem = sudo ? sudoProblem(err.toString(), session.exitCode) : null;
        if (problem == SudoProblem.missing) {
          result.error = 'sudo is not installed on ${t.name}.';
          break;
        }
        if (problem == SudoProblem.notAllowed) {
          _sudoPasswords.remove(t.id);
          result.error = 'Your user may not use sudo on ${t.name}.';
          break;
        }
        if (problem == SudoProblem.needsPassword) {
          // Nothing of the command has run yet: ask, then run it again.
          wrong = password != null;
          _sudoPasswords.remove(t.id);
          if (!mounted) break;
          password = await _askSudoPassword(t, wrong: wrong);
          if (password == null) {
            result.error = 'Not run: sudo needs your password.';
            break;
          }
          continue;
        }
        if (password != null) _sudoPasswords[t.id] = password;
        result.exitCode = session.exitCode;
        result.signal = session.exitSignal?.signalName;
        if (sudo && RegExp(r'a terminal is required|no tty present', caseSensitive: false).hasMatch(err.toString())) {
          result.append('\nThis server asks sudo for a password on every command. Run it in the Terminal tab instead.\n');
        }
        break;
      }
    } catch (e) {
      result.error = describeError(e);
    } finally {
      result
        ..running = false
        ..took = stopwatch.elapsed
        ..session = null;
      if (mounted) setState(() {});
    }
  }

  Future<String?> _askSudoPassword(Target t, {required bool wrong}) async {
    final user = switch (t) {
      Server s => s.username,
      Computer c => c.user,
      _ => '',
    };
    final r = await showDialog<List<String>>(
      context: context,
      barrierDismissible: false,
      builder: (ctx) => TextFieldsDialog(
        title: wrong ? 'Wrong sudo password' : 'sudo password',
        text: '${user.isEmpty ? 'Your' : 'The'} password${user.isEmpty ? '' : ' of $user'} on ${t.name}, for sudo. Kept in memory until you close the app.',
        fields: const [(label: 'Password', secret: true)],
        action: 'Run',
      ),
    );
    final pw = r?.first;
    return pw == null || pw.isEmpty ? null : pw;
  }

  void _stop(RunResult r) {
    r.session?.kill(SSHSignal.INT);
    Future.delayed(const Duration(seconds: 1), () {
      if (r.running) r.session?.close();
    });
  }

  @override
  Widget build(BuildContext context) {
    super.build(context);
    final scope = AppScope.of(context);
    final history = scope.store.historyFor(widget.target.id);
    final chips = <String>[...history.take(6), ..._quick.where((q) => !history.take(6).contains(q))];
    final snippets = scope.store.snippets;
    return Column(children: [
      Padding(
        padding: const EdgeInsets.fromLTRB(12, 12, 12, 4),
        child: Row(crossAxisAlignment: CrossAxisAlignment.end, children: [
          Expanded(
            child: TextField(
              controller: _command,
              minLines: 1,
              maxLines: 5,
              autocorrect: false,
              enableSuggestions: false,
              keyboardType: TextInputType.multiline,
              style: Hd.monoStyle(context, size: 14),
              decoration: InputDecoration(
                hintText: widget.target is Computer && (widget.target as Computer).isWindows ? 'Command, e.g. Get-Process' : 'Command, e.g. df -h',
                hintStyle: Hd.monoStyle(context, size: 14, color: Hd.muted(context)),
                filled: true,
                fillColor: Theme.of(context).colorScheme.surfaceContainer,
                contentPadding: const EdgeInsets.symmetric(horizontal: 14, vertical: 14),
                border: OutlineInputBorder(borderRadius: BorderRadius.circular(12), borderSide: BorderSide(color: Hd.line(context))),
                enabledBorder: OutlineInputBorder(borderRadius: BorderRadius.circular(12), borderSide: BorderSide(color: Hd.line(context))),
                focusedBorder: OutlineInputBorder(borderRadius: BorderRadius.circular(12), borderSide: BorderSide(color: Theme.of(context).colorScheme.primary, width: 1.6)),
              ),
            ),
          ),
          const SizedBox(width: 8),
          SizedBox(
            height: 52,
            child: FilledButton.icon(
              onPressed: () => _run(),
              icon: const Icon(Icons.play_arrow),
              label: const Text('Run'),
            ),
          ),
        ]),
      ),
      SizedBox(
        height: 44,
        child: ListView(
          scrollDirection: Axis.horizontal,
          padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 4),
          children: [
            for (final s in snippets)
              Padding(
                padding: const EdgeInsets.only(right: 6),
                child: ActionChip(
                  avatar: const Icon(Icons.bookmark_outline, size: 16),
                  label: Text(s.name.isEmpty ? s.command : s.name),
                  onPressed: () => _command.text = s.command,
                ),
              ),
            for (final q in chips)
              Padding(
                padding: const EdgeInsets.only(right: 6),
                child: ActionChip(
                  label: Text(q, style: Hd.monoStyle(context, size: 12.5)),
                  onPressed: () => _command.text = q,
                ),
              ),
          ],
        ),
      ),
      Expanded(
        child: _results.isEmpty
            ? Center(
                child: Padding(
                  padding: const EdgeInsets.all(32),
                  child: Text(
                    'Type a command and press Run.\nTap a suggestion to fill it in.',
                    textAlign: TextAlign.center,
                    style: TextStyle(color: Hd.muted(context), height: 1.5),
                  ),
                ),
              )
            : ListView.builder(
                padding: const EdgeInsets.fromLTRB(12, 6, 12, 24),
                itemCount: _results.length,
                itemBuilder: (context, i) => ResultCard(
                  result: _results[i],
                  onStop: () => _stop(_results[i]),
                  onAgain: () => _run(_results[i].command),
                ),
              ),
      ),
    ]);
  }
}

class ResultCard extends StatefulWidget {
  const ResultCard({super.key, required this.result, required this.onStop, required this.onAgain});
  final RunResult result;
  final VoidCallback onStop;
  final VoidCallback onAgain;

  @override
  State<ResultCard> createState() => _ResultCardState();
}

class _ResultCardState extends State<ResultCard> {
  bool _expanded = false;
  static const _previewLines = 60;

  @override
  Widget build(BuildContext context) {
    final r = widget.result;
    final c = Theme.of(context).colorScheme;
    final ok = r.error == null && r.exitCode == 0;
    final Widget status;
    if (r.running) {
      status = const SizedBox(width: 16, height: 16, child: CircularProgressIndicator(strokeWidth: 2));
    } else {
      status = Icon(ok ? Icons.check_circle : Icons.cancel, size: 18, color: ok ? Hd.ok(context) : Hd.bad(context));
    }
    final text = r.out.toString();
    final lines = text.split('\n');
    final long = lines.length > _previewLines;
    final shown = long && !_expanded ? lines.sublist(lines.length - _previewLines).join('\n') : text;
    final meta = <String>[
      if (r.took != null) _fmt(r.took!),
      if (r.exitCode != null) 'exit ${r.exitCode}',
      if (r.signal != null) 'stopped (${r.signal})',
    ].join(' · ');
    return Container(
      margin: const EdgeInsets.only(bottom: 10),
      decoration: BoxDecoration(color: c.surfaceContainer, borderRadius: BorderRadius.circular(12), border: Border.all(color: Hd.line(context))),
      child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
        Padding(
          padding: const EdgeInsets.fromLTRB(12, 10, 4, 6),
          child: Row(children: [
            status,
            const SizedBox(width: 10),
            Expanded(child: Text(r.command, maxLines: 2, overflow: TextOverflow.ellipsis, style: Hd.monoStyle(context, size: 13, weight: FontWeight.w600))),
            if (r.running)
              TextButton(onPressed: widget.onStop, child: const Text('Stop'))
            else ...[
              IconButton(
                tooltip: 'Copy output',
                visualDensity: VisualDensity.compact,
                icon: const Icon(Icons.copy, size: 18),
                onPressed: () {
                  Clipboard.setData(ClipboardData(text: text));
                  showMessage(context, 'Output copied.');
                },
              ),
              IconButton(tooltip: 'Run again', visualDensity: VisualDensity.compact, icon: const Icon(Icons.replay, size: 19), onPressed: widget.onAgain),
            ],
          ]),
        ),
        if (meta.isNotEmpty)
          Padding(
            padding: const EdgeInsets.fromLTRB(38, 0, 12, 6),
            child: Text(meta, style: TextStyle(fontSize: 12, color: ok || r.running ? Hd.muted(context) : Hd.bad(context))),
          ),
        if (r.error != null)
          Padding(padding: const EdgeInsets.fromLTRB(12, 0, 12, 12), child: Text(r.error!, style: TextStyle(color: Hd.bad(context)))),
        if (text.isNotEmpty)
          Container(
            decoration: BoxDecoration(
              color: Hd.sunken(context),
              borderRadius: const BorderRadius.vertical(bottom: Radius.circular(12)),
              border: Border(top: BorderSide(color: Hd.line(context))),
            ),
            padding: const EdgeInsets.fromLTRB(12, 10, 12, 12),
            child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
              if (long && !_expanded || r.truncated)
                GestureDetector(
                  onTap: () => setState(() => _expanded = true),
                  child: Padding(
                    padding: const EdgeInsets.only(bottom: 6),
                    child: Text(
                      r.truncated ? 'Showing the end of a long output.' : 'Showing the last $_previewLines of ${lines.length} lines. Tap to show all.',
                      style: TextStyle(fontSize: 12, color: Theme.of(context).colorScheme.primary),
                    ),
                  ),
                ),
              SingleChildScrollView(
                scrollDirection: Axis.horizontal,
                child: SelectableText(shown.trimRight(), style: Hd.monoStyle(context, size: 12.5)),
              ),
            ]),
          ),
      ]),
    );
  }

  String _fmt(Duration d) {
    if (d.inMilliseconds < 1000) return '${d.inMilliseconds} ms';
    if (d.inSeconds < 60) return '${(d.inMilliseconds / 1000).toStringAsFixed(1)} s';
    return '${d.inMinutes} min ${d.inSeconds % 60} s';
  }
}
