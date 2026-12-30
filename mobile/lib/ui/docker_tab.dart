import 'dart:async';
import 'dart:convert';

import 'package:dartssh2/dartssh2.dart';

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';

import '../models.dart';
import '../ssh/connector.dart';
import '../ssh/docker.dart';
import 'prompts.dart';
import 'scope.dart';
import 'terminal_tab.dart';
import 'theme.dart';

/// Containers on the server, grouped by Compose project, with health and
/// usage. Tap a container for its shell, logs and start/stop/restart.
class DockerTab extends StatefulWidget {
  const DockerTab({super.key, required this.target, this.initial});
  final Target target;

  /// Data to show from the start (screenshot tests).
  final DockerResult? initial;

  @override
  State<DockerTab> createState() => _DockerTabState();
}

class _DockerTabState extends State<DockerTab> with AutomaticKeepAliveClientMixin {
  DockerResult? _data;
  bool _loading = false;
  String? _error;
  DateTime? _at;
  bool _showStopped = true;
  final _busy = <String, String>{};

  @override
  bool get wantKeepAlive => true;

  @override
  void initState() {
    super.initState();
    _data = widget.initial;
    if (_data == null) WidgetsBinding.instance.addPostFrameCallback((_) => _load());
  }

  Future<void> _load() async {
    if (_loading) return;
    setState(() {
      _loading = true;
      _error = null;
    });
    try {
      final live = await AppScope.of(context).sessions.connect(widget.target);
      final res = await live.client.runWithResult(dockerCommand, stderr: false);
      final data = parseDocker(utf8.decode(res.stdout, allowMalformed: true));
      if (!mounted) return;
      setState(() {
        _data = data;
        _at = DateTime.now();
      });
    } catch (e) {
      if (mounted) setState(() => _error = describeError(e));
    } finally {
      if (mounted) setState(() => _loading = false);
    }
  }

  Future<void> _action(DockerContainer c, String action) async {
    if (action != 'start') {
      final ok = await confirm(
        context,
        title: '${action == 'stop' ? 'Stop' : 'Restart'} ${c.name}?',
        text: action == 'stop'
            ? 'The container stops until you start it again. Anything it serves is offline meanwhile.'
            : 'The container stops and starts again. Anything it serves is offline for a moment.',
        action: action == 'stop' ? 'Stop' : 'Restart',
        danger: action == 'stop',
      );
      if (!ok || !mounted) return;
    }
    setState(() => _busy[c.id] = action);
    try {
      final live = await AppScope.of(context).sessions.connect(widget.target);
      final res = await live.client.runWithResult(containerActionCommand(action, c.name));
      if (res.exitCode != 0) {
        throw ConnectError(utf8.decode(res.stderr, allowMalformed: true).trim().isEmpty ? 'docker $action failed.' : utf8.decode(res.stderr).trim());
      }
      if (mounted) showMessage(context, '${c.name}: ${action == 'start' ? 'started' : action == 'stop' ? 'stopped' : 'restarted'}.');
    } catch (e) {
      if (mounted) showMessage(context, describeError(e), error: true);
    } finally {
      if (mounted) setState(() => _busy.remove(c.id));
      _load();
    }
  }

  Future<void> _menu(DockerContainer c) async {
    final choice = await showModalBottomSheet<String>(
      context: context,
      showDragHandle: true,
      builder: (ctx) => SafeArea(
        child: Column(mainAxisSize: MainAxisSize.min, children: [
          Padding(
            padding: const EdgeInsets.fromLTRB(20, 0, 20, 4),
            child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
              Text(c.name, style: Theme.of(ctx).textTheme.titleMedium),
              Text(c.image, style: Hd.monoStyle(ctx, size: 12, color: Hd.muted(ctx))),
            ]),
          ),
          ListTile(
            enabled: c.running,
            leading: const Icon(Icons.terminal),
            title: const Text('Shell'),
            subtitle: c.running ? null : const Text('Start the container first'),
            onTap: () => Navigator.of(ctx).pop('shell'),
          ),
          ListTile(leading: const Icon(Icons.receipt_long_outlined), title: const Text('Logs'), onTap: () => Navigator.of(ctx).pop('logs')),
          if (c.running) ListTile(leading: const Icon(Icons.restart_alt), title: const Text('Restart'), onTap: () => Navigator.of(ctx).pop('restart')),
          if (c.running)
            ListTile(leading: Icon(Icons.stop_circle_outlined, color: Hd.bad(ctx)), title: Text('Stop', style: TextStyle(color: Hd.bad(ctx))), onTap: () => Navigator.of(ctx).pop('stop')),
          if (!c.running) ListTile(leading: const Icon(Icons.play_arrow), title: const Text('Start'), onTap: () => Navigator.of(ctx).pop('start')),
          ListTile(
            leading: const Icon(Icons.system_update_alt),
            title: Text(c.isCompose ? 'Pull image and update' : 'Pull latest image'),
            subtitle: Text(c.isCompose ? 'Recreates ${c.service} only if the image changed' : 'Not started by Compose: pulls only'),
            onTap: () => Navigator.of(ctx).pop('update'),
          ),
          ListTile(leading: Icon(Icons.delete_sweep_outlined, color: Hd.bad(ctx)), title: Text('Clear logs', style: TextStyle(color: Hd.bad(ctx))), onTap: () => Navigator.of(ctx).pop('clear')),
          ListTile(leading: const Icon(Icons.copy), title: const Text('Copy name'), onTap: () => Navigator.of(ctx).pop('copy')),
          const SizedBox(height: 8),
        ]),
      ),
    );
    if (!mounted || choice == null) return;
    switch (choice) {
      case 'shell':
        await Navigator.of(context).push(MaterialPageRoute(builder: (_) => ContainerShellScreen(target: widget.target, container: c.name)));
      case 'logs':
        await Navigator.of(context).push(MaterialPageRoute(builder: (_) => ContainerLogsScreen(target: widget.target, container: c.name)));
      case 'update':
        final ok = await confirm(
          context,
          title: c.isCompose ? 'Pull and update ${c.service}?' : 'Pull the image of ${c.name}?',
          text: c.isCompose
              ? 'Pulls ${c.image} with Docker Compose in ${c.workingDir}. If the image changed, only this service is recreated and is offline for a moment. If nothing changed, nothing restarts.'
              : 'Pulls the latest ${c.image}. This container was not started by Docker Compose, so Hostdeck cannot recreate it with the same settings.',
          action: c.isCompose ? 'Pull and update' : 'Pull image',
        );
        if (!ok || !mounted) return;
        await Navigator.of(context).push(MaterialPageRoute(builder: (_) => ContainerUpdateScreen(target: widget.target, container: c)));
        _load();
      case 'clear':
        await clearContainerLogs(context, widget.target, c.name, running: c.running);
        _load();
      case 'copy':
        await Clipboard.setData(ClipboardData(text: c.name));
        if (mounted) showMessage(context, 'Name copied.');
      default:
        await _action(c, choice);
    }
  }

  @override
  Widget build(BuildContext context) {
    super.build(context);
    final data = _data;
    final all = data != null && data.ok ? data.containers : const <DockerContainer>[];
    final running = all.where((c) => c.running).length;
    final unhealthy = all.where((c) => c.health == 'unhealthy').length;
    final shown = all.where((c) => _showStopped || c.running).toList();
    final t = widget.target;
    final appDir = t is Server ? t.startDir.replaceAll(RegExp(r'/+$'), '') : '';

    final children = <Widget>[];
    if (_error != null) {
      children.add(_Note(text: _error!, error: true));
    } else if (data == null) {
      children.add(const Padding(padding: EdgeInsets.all(40), child: Center(child: CircularProgressIndicator())));
    } else if (!data.ok) {
      children.add(_Note(title: data.status == 'missing' ? 'Docker not found' : 'No access to Docker', text: data.message, detail: data.detail));
    } else if (all.isEmpty) {
      children.add(const _Note(text: 'No containers on this server.'));
    } else {
      final groups = <String, List<DockerContainer>>{};
      for (final c in shown) {
        groups.putIfAbsent(c.project, () => []).add(c);
      }
      final keys = groups.keys.toList()
        ..sort((a, b) {
          if (a.isEmpty != b.isEmpty) return a.isEmpty ? 1 : -1;
          return a.compareTo(b);
        });
      for (final k in keys) {
        final items = groups[k]!;
        final dir = items.firstWhere((c) => c.workingDir.isNotEmpty, orElse: () => items.first).workingDir;
        final isApp = appDir.isNotEmpty && dir.replaceAll(RegExp(r'/+$'), '') == appDir;
        children.add(Padding(
          padding: const EdgeInsets.fromLTRB(20, 18, 16, 6),
          child: Row(children: [
            Text(k.isEmpty ? 'Other containers' : k, style: const TextStyle(fontWeight: FontWeight.w600, fontSize: 14.5)),
            if (isApp) ...[const SizedBox(width: 8), _Badge('App folder', color: Hd.ok(context))],
            const SizedBox(width: 10),
            Expanded(child: Text(dir, maxLines: 1, overflow: TextOverflow.ellipsis, style: Hd.monoStyle(context, size: 11.5, color: Hd.muted(context)))),
          ]),
        ));
        children.add(Container(
          margin: const EdgeInsets.symmetric(horizontal: 12),
          decoration: BoxDecoration(
            color: Theme.of(context).colorScheme.surfaceContainer,
            borderRadius: BorderRadius.circular(14),
            border: Border.all(color: Hd.line(context)),
          ),
          child: Column(children: [
            for (var i = 0; i < items.length; i++) ...[
              if (i > 0) Divider(height: 1, color: Hd.line(context)),
              _ContainerTile(container: items[i], busy: _busy[items[i].id], onTap: () => _menu(items[i])),
            ],
          ]),
        ));
      }
    }

    final at = _at;
    return Column(children: [
      Container(
        decoration: BoxDecoration(border: Border(bottom: BorderSide(color: Hd.line(context)))),
        padding: const EdgeInsets.fromLTRB(12, 6, 4, 6),
        child: Row(children: [
          if (data != null && data.ok) ...[
            _Badge('$running running', color: Hd.ok(context)),
            if (all.length > running) ...[const SizedBox(width: 6), _Badge('${all.length - running} stopped')],
            if (unhealthy > 0) ...[const SizedBox(width: 6), _Badge('$unhealthy unhealthy', color: Hd.bad(context))],
          ],
          const Spacer(),
          if (at != null && !_loading)
            Text('${at.hour.toString().padLeft(2, '0')}:${at.minute.toString().padLeft(2, '0')}:${at.second.toString().padLeft(2, '0')}',
                style: TextStyle(fontSize: 12, color: Hd.muted(context))),
          IconButton(
            tooltip: _showStopped ? 'Hide stopped' : 'Show stopped',
            icon: Icon(_showStopped ? Icons.visibility_outlined : Icons.visibility_off_outlined),
            onPressed: () => setState(() => _showStopped = !_showStopped),
          ),
          IconButton(
            tooltip: 'Refresh',
            onPressed: _loading ? null : _load,
            icon: _loading ? const SizedBox(width: 18, height: 18, child: CircularProgressIndicator(strokeWidth: 2)) : const Icon(Icons.refresh),
          ),
        ]),
      ),
      Expanded(
        child: RefreshIndicator(
          onRefresh: _load,
          child: ListView(physics: const AlwaysScrollableScrollPhysics(), padding: const EdgeInsets.only(bottom: 32), children: children),
        ),
      ),
    ]);
  }
}

class _Badge extends StatelessWidget {
  const _Badge(this.text, {this.color});
  final String text;
  final Color? color;

  @override
  Widget build(BuildContext context) {
    final c = color ?? Hd.muted(context);
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 2),
      decoration: BoxDecoration(color: c.withValues(alpha: 0.14), borderRadius: BorderRadius.circular(999)),
      child: Text(text, style: TextStyle(fontSize: 12, color: c, fontWeight: FontWeight.w500)),
    );
  }
}

class _Note extends StatelessWidget {
  const _Note({this.title, required this.text, this.detail = '', this.error = false});
  final String? title;
  final String text;
  final String detail;
  final bool error;

  @override
  Widget build(BuildContext context) => Padding(
        padding: const EdgeInsets.all(28),
        child: Column(children: [
          if (title != null) ...[Text(title!, style: Theme.of(context).textTheme.titleMedium), const SizedBox(height: 8)],
          Text(text, textAlign: TextAlign.center, style: TextStyle(color: error ? Hd.bad(context) : Hd.muted(context), height: 1.45)),
          if (detail.isNotEmpty) ...[const SizedBox(height: 8), Text(detail, textAlign: TextAlign.center, style: Hd.monoStyle(context, size: 11.5, color: Hd.muted(context)))],
        ]),
      );
}

class _ContainerTile extends StatelessWidget {
  const _ContainerTile({required this.container, required this.onTap, this.busy});
  final DockerContainer container;
  final VoidCallback onTap;
  final String? busy;

  @override
  Widget build(BuildContext context) {
    final c = container;
    final Color dot;
    if (c.health == 'unhealthy' || (c.state == 'exited' && !c.status.startsWith('Exited (0)'))) {
      dot = Hd.bad(context);
    } else if (c.running && c.health != 'starting') {
      dot = Hd.ok(context);
    } else if (c.running || c.state == 'restarting' || c.state == 'paused') {
      dot = Hd.warn;
    } else {
      dot = Hd.muted(context).withValues(alpha: 0.5);
    }
    final u = c.usage;
    final ports = c.ports.where((p) => p.published && p.proto == 'tcp').map((p) => p.label).join('  ');
    return InkWell(
      onTap: onTap,
      child: Padding(
        padding: const EdgeInsets.fromLTRB(14, 11, 12, 11),
        child: Row(crossAxisAlignment: CrossAxisAlignment.start, children: [
          Padding(padding: const EdgeInsets.only(top: 6), child: Container(width: 9, height: 9, decoration: BoxDecoration(color: dot, shape: BoxShape.circle))),
          const SizedBox(width: 12),
          Expanded(
            child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
              Row(children: [
                Flexible(child: Text(c.title, maxLines: 1, overflow: TextOverflow.ellipsis, style: TextStyle(fontWeight: FontWeight.w600, fontSize: 15, color: c.running ? null : Hd.muted(context)))),
                if (c.health.isNotEmpty) ...[
                  const SizedBox(width: 8),
                  _Badge(c.health, color: c.health == 'healthy' ? Hd.ok(context) : c.health == 'unhealthy' ? Hd.bad(context) : Hd.warn),
                ],
              ]),
              const SizedBox(height: 2),
              Text(c.image, maxLines: 1, overflow: TextOverflow.ellipsis, style: Hd.monoStyle(context, size: 11.5, color: Hd.muted(context))),
              const SizedBox(height: 4),
              Text(
                busy != null ? '${busy == 'start' ? 'Starting' : busy == 'stop' ? 'Stopping' : 'Restarting'}…' : c.statusText,
                style: TextStyle(fontSize: 12.5, color: Hd.muted(context)),
              ),
              if (ports.isNotEmpty) Text('Ports $ports', style: Hd.monoStyle(context, size: 11.5, color: Hd.muted(context))),
            ]),
          ),
          if (c.running && u != null)
            Column(crossAxisAlignment: CrossAxisAlignment.end, children: [
              Text('${(u.cpu ?? 0).toStringAsFixed(1)}%', style: Hd.monoStyle(context, size: 12.5)),
              const SizedBox(height: 2),
              Text(u.memUsed, style: Hd.monoStyle(context, size: 12.5, color: (u.memPercent ?? 0) >= 80 ? Hd.usage(context, (u.memPercent ?? 0).round()) : null)),
              Text('CPU · memory', style: TextStyle(fontSize: 10.5, color: Hd.muted(context))),
            ]),
        ]),
      ),
    );
  }
}

/// A terminal inside a container, full screen.
class ContainerShellScreen extends StatelessWidget {
  const ContainerShellScreen({super.key, required this.target, required this.container});
  final Target target;
  final String container;

  @override
  Widget build(BuildContext context) => Scaffold(
        appBar: AppBar(
          titleSpacing: 0,
          title: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
            Text(container, maxLines: 1, overflow: TextOverflow.ellipsis),
            Text('Shell in container on ${target.name}', style: TextStyle(fontSize: 12, color: Hd.muted(context))),
          ]),
        ),
        body: TerminalTab(target: target, active: true, command: containerShellCommand(container)),
      );
}

/// Ask, then empty a container's log. Returns true when cleared.
Future<bool> clearContainerLogs(BuildContext context, Target target, String container, {bool running = true}) async {
  final ok = await confirm(
    context,
    title: 'Clear the logs of $container?',
    text: running
        ? 'Everything Docker kept from this container\'s output is deleted, including rotated files. This cannot be undone. The container is stopped while its log is emptied and started again right after, so it is offline for a moment.'
        : 'Everything Docker kept from this container\'s output is deleted, including rotated files. This cannot be undone.',
    action: 'Clear logs',
    danger: true,
  );
  if (!ok || !context.mounted) return false;
  try {
    final live = await AppScope.of(context).sessions.connect(target);
    final res = await live.client.runWithResult(containerClearLogsCommand(container));
    final problem = clearLogsProblem(utf8.decode(res.stdout, allowMalformed: true));
    if (context.mounted) showMessage(context, problem ?? '$container: logs cleared.', error: problem != null);
    return problem == null;
  } catch (e) {
    if (context.mounted) showMessage(context, describeError(e), error: true);
    return false;
  }
}

const _sinceOptions = [('', 'Any time'), ('10m', 'Last 10 minutes'), ('1h', 'Last hour'), ('6h', 'Last 6 hours'), ('1d', 'Last 24 hours')];

/// A container's log: last N lines, a time range, live follow and search,
/// with restart and clear.
class ContainerLogsScreen extends StatefulWidget {
  const ContainerLogsScreen({super.key, required this.target, required this.container});
  final Target target;
  final String container;

  @override
  State<ContainerLogsScreen> createState() => _ContainerLogsScreenState();
}

class _ContainerLogsScreenState extends State<ContainerLogsScreen> {
  static const _maxText = 1024 * 1024;
  String _text = '';
  bool _loading = true;
  int _lines = 100;
  String _since = '';
  SSHSession? _follow;
  bool _stoppedByUs = false;
  final _scroll = ScrollController();
  final _search = TextEditingController();

  @override
  void initState() {
    super.initState();
    _search.addListener(() => setState(() {}));
    WidgetsBinding.instance.addPostFrameCallback((_) => _load());
  }

  @override
  void dispose() {
    _stopFollow(quiet: true);
    _scroll.dispose();
    _search.dispose();
    super.dispose();
  }

  void _toBottom() {
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (_scroll.hasClients) _scroll.jumpTo(_scroll.position.maxScrollExtent);
    });
  }

  Future<void> _load() async {
    setState(() => _loading = true);
    try {
      final live = await AppScope.of(context).sessions.connect(widget.target);
      final res = await live.client.runWithResult(containerLogsCommand(widget.container, lines: _lines, since: _since));
      if (!mounted) return;
      setState(() => _text = utf8.decode(res.stdout, allowMalformed: true));
      _toBottom();
    } catch (e) {
      if (mounted) setState(() => _text = describeError(e));
    } finally {
      if (mounted) setState(() => _loading = false);
    }
  }

  Future<void> _startFollow() async {
    setState(() {
      _text = '';
      _loading = true;
      _stoppedByUs = false;
    });
    try {
      final live = await AppScope.of(context).sessions.connect(widget.target);
      final session = await live.client.execute(containerFollowCommand(widget.container, lines: _lines, since: _since));
      if (!mounted) {
        session.close();
        return;
      }
      setState(() {
        _follow = session;
        _loading = false;
      });
      session.stdout.cast<List<int>>().transform(const Utf8Decoder(allowMalformed: true)).listen((s) {
        if (!mounted) return;
        final atBottom = !_scroll.hasClients || _scroll.position.maxScrollExtent - _scroll.offset < 60;
        setState(() {
          _text += s;
          if (_text.length > _maxText) _text = _text.substring(_text.length - _maxText ~/ 2);
        });
        if (atBottom) _toBottom();
      });
      session.done.whenComplete(() {
        if (!mounted || _follow != session) return;
        setState(() {
          _follow = null;
          if (!_stoppedByUs) _text += '\n[Stopped following: the container stopped or the connection closed.]\n';
        });
      });
    } catch (e) {
      if (mounted) {
        setState(() {
          _text = describeError(e);
          _loading = false;
        });
      }
    }
  }

  void _stopFollow({bool quiet = false}) {
    final s = _follow;
    if (s == null) return;
    _stoppedByUs = true;
    _follow = null;
    s.close();
    if (!quiet && mounted) setState(() {});
  }

  void _reload() {
    if (_follow != null) {
      _stopFollow();
      _startFollow();
    } else {
      _load();
    }
  }

  Future<void> _restart() async {
    final ok = await confirm(context,
        title: 'Restart ${widget.container}?', text: 'The container stops and starts again. Anything it serves is offline for a moment.', action: 'Restart');
    if (!ok || !mounted) return;
    final wasLive = _follow != null;
    _stopFollow();
    try {
      final live = await AppScope.of(context).sessions.connect(widget.target);
      final res = await live.client.runWithResult(containerActionCommand('restart', widget.container));
      if (!mounted) return;
      showMessage(context, res.exitCode == 0 ? '${widget.container}: restarted.' : utf8.decode(res.stderr, allowMalformed: true).trim(), error: res.exitCode != 0);
    } catch (e) {
      if (mounted) showMessage(context, describeError(e), error: true);
    }
    if (!mounted) return;
    wasLive ? _startFollow() : _load();
  }

  Future<void> _clear() async {
    final wasLive = _follow != null;
    if (!await clearContainerLogs(context, widget.target, widget.container) || !mounted) return;
    _stopFollow();
    wasLive ? _startFollow() : _load();
  }

  @override
  Widget build(BuildContext context) {
    final query = _search.text.trim().toLowerCase();
    var shown = _text;
    String? count;
    if (query.isNotEmpty) {
      final all = _text.split('\n').where((l) => l.isNotEmpty).toList();
      final hits = all.where((l) => l.toLowerCase().contains(query)).toList();
      shown = hits.join('\n');
      count = '${hits.length} of ${all.length} lines';
    }
    final live = _follow != null;
    return Scaffold(
      appBar: AppBar(
        titleSpacing: 0,
        title: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
          Text(widget.container, maxLines: 1, overflow: TextOverflow.ellipsis),
          Text(
            [
              live ? 'Following' : 'Last $_lines lines',
              if (_since.isNotEmpty) _sinceOptions.firstWhere((o) => o.$1 == _since).$2.toLowerCase(),
            ].join(' · '),
            style: TextStyle(fontSize: 12, color: live ? Hd.ok(context) : Hd.muted(context)),
          ),
        ]),
        actions: [
          IconButton(
            tooltip: live ? 'Stop following' : 'Follow new lines',
            isSelected: live,
            icon: const Icon(Icons.play_circle_outline),
            selectedIcon: Icon(Icons.pause_circle, color: Hd.ok(context)),
            onPressed: () => live ? _stopFollow() : _startFollow(),
          ),
          IconButton(tooltip: 'Refresh', onPressed: _loading ? null : _reload, icon: const Icon(Icons.refresh)),
          PopupMenuButton<String>(
            tooltip: 'More',
            onSelected: (v) {
              if (v.startsWith('lines:')) {
                _lines = int.parse(v.substring(6));
                _reload();
              } else if (v.startsWith('since:')) {
                _since = v.substring(6);
                _reload();
              } else if (v == 'copy') {
                Clipboard.setData(ClipboardData(text: shown));
                showMessage(context, 'Logs copied.');
              } else if (v == 'restart') {
                _restart();
              } else if (v == 'clear') {
                _clear();
              }
            },
            itemBuilder: (_) => [
              for (final n in const [100, 300, 1000, 5000]) CheckedPopupMenuItem(value: 'lines:$n', checked: _lines == n, child: Text('Last $n lines')),
              const PopupMenuDivider(),
              for (final o in _sinceOptions) CheckedPopupMenuItem(value: 'since:${o.$1}', checked: _since == o.$1, child: Text(o.$2)),
              const PopupMenuDivider(),
              const PopupMenuItem(value: 'copy', child: Text('Copy')),
              const PopupMenuItem(value: 'restart', child: Text('Restart container')),
              PopupMenuItem(value: 'clear', child: Text('Clear logs', style: TextStyle(color: Hd.bad(context)))),
            ],
          ),
        ],
      ),
      body: Column(children: [
        Padding(
          padding: const EdgeInsets.fromLTRB(12, 6, 12, 6),
          child: TextField(
            controller: _search,
            decoration: InputDecoration(
              isDense: true,
              prefixIcon: const Icon(Icons.search, size: 20),
              hintText: 'Search the log',
              suffixText: count,
              border: OutlineInputBorder(borderRadius: BorderRadius.circular(10)),
            ),
          ),
        ),
        Expanded(
          child: _loading && _text.isEmpty
              ? const Center(child: CircularProgressIndicator())
              : Container(
                  width: double.infinity,
                  color: Hd.sunken(context),
                  child: SingleChildScrollView(
                    controller: _scroll,
                    padding: const EdgeInsets.fromLTRB(12, 10, 12, 40),
                    child: SelectableText(
                      shown.trim().isEmpty ? (query.isEmpty ? 'No log output.' : 'No lines match.') : shown,
                      style: Hd.monoStyle(context, size: 11.5),
                    ),
                  ),
                ),
        ),
      ]),
    );
  }
}

/// Pull a container's image and update it, with the output as it comes.
class ContainerUpdateScreen extends StatefulWidget {
  const ContainerUpdateScreen({super.key, required this.target, required this.container});
  final Target target;
  final DockerContainer container;

  @override
  State<ContainerUpdateScreen> createState() => _ContainerUpdateScreenState();
}

class _ContainerUpdateScreenState extends State<ContainerUpdateScreen> {
  String _out = '';
  bool _running = true;
  String _result = '';
  bool _ok = true;

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addPostFrameCallback((_) => _run());
  }

  Future<void> _run() async {
    final c = widget.container;
    try {
      final live = await AppScope.of(context).sessions.connect(widget.target);
      final session = await live.client.execute(containerUpdateCommand(c));
      final done = Completer<void>();
      var open = 2;
      void finished() {
        if (--open == 0 && !done.isCompleted) done.complete();
      }

      void add(String s) {
        if (!mounted) return;
        setState(() => _out += s);
      }

      session.stdout.cast<List<int>>().transform(const Utf8Decoder(allowMalformed: true)).listen(add, onDone: finished, onError: (_) => finished());
      session.stderr.cast<List<int>>().transform(const Utf8Decoder(allowMalformed: true)).listen(add, onDone: finished, onError: (_) => finished());
      await session.done;
      await done.future.timeout(const Duration(seconds: 2), onTimeout: () {});
      final outcome = updateOutcome(_out);
      final code = session.exitCode;
      if (!mounted) return;
      final (ok, message) = switch (outcome) {
          'uptodate' => (true, 'Already up to date: no newer image, nothing was restarted.'),
          'updated' => (true, 'Updated: ${c.service} now runs the new image.'),
          'pulled' => (true, 'A newer image was downloaded. This container was not started by Docker Compose: recreate it the way you created it to use the new image.'),
          'nocompose' => (false, 'Docker Compose is not installed on the server, so the service cannot be updated.'),
          _ => code == 0 ? (true, 'Done.') : (false, 'Failed with exit code $code. See the output below.'),
        };
      setState(() {
        _ok = ok;
        _result = message;
      });
    } catch (e) {
      if (mounted) {
        setState(() {
          _ok = false;
          _result = describeError(e);
        });
      }
    } finally {
      if (mounted) setState(() => _running = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final c = widget.container;
    return Scaffold(
      appBar: AppBar(titleSpacing: 0, title: Text(c.isCompose ? 'Update ${c.service}' : 'Pull ${c.image}', maxLines: 1, overflow: TextOverflow.ellipsis)),
      body: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
        Padding(
          padding: const EdgeInsets.fromLTRB(16, 14, 16, 12),
          child: _running
              ? Row(children: [
                  const SizedBox(width: 18, height: 18, child: CircularProgressIndicator(strokeWidth: 2)),
                  const SizedBox(width: 12),
                  Expanded(child: Text(c.isCompose ? 'Pulling ${c.image} and updating ${c.service}…' : 'Pulling ${c.image}…')),
                ])
              : Text(_result, style: TextStyle(fontWeight: FontWeight.w600, color: _ok ? Hd.ok(context) : Hd.bad(context), height: 1.4)),
        ),
        Expanded(
          child: Container(
            color: Hd.sunken(context),
            child: SingleChildScrollView(
              reverse: true,
              padding: const EdgeInsets.fromLTRB(12, 10, 12, 40),
              child: SelectableText(withoutMarks(_out), style: Hd.monoStyle(context, size: 11.5)),
            ),
          ),
        ),
      ]),
    );
  }
}
