import 'dart:convert';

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

/// The last lines of a container's log.
class ContainerLogsScreen extends StatefulWidget {
  const ContainerLogsScreen({super.key, required this.target, required this.container});
  final Target target;
  final String container;

  @override
  State<ContainerLogsScreen> createState() => _ContainerLogsScreenState();
}

class _ContainerLogsScreenState extends State<ContainerLogsScreen> {
  String _text = '';
  bool _loading = true;
  int _lines = 300;
  final _scroll = ScrollController();

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addPostFrameCallback((_) => _load());
  }

  @override
  void dispose() {
    _scroll.dispose();
    super.dispose();
  }

  Future<void> _load() async {
    setState(() => _loading = true);
    try {
      final live = await AppScope.of(context).sessions.connect(widget.target);
      final res = await live.client.runWithResult(containerLogsCommand(widget.container, lines: _lines));
      final text = utf8.decode(res.stdout, allowMalformed: true);
      if (!mounted) return;
      setState(() => _text = text.trim().isEmpty ? 'No log output.' : text);
      WidgetsBinding.instance.addPostFrameCallback((_) {
        if (_scroll.hasClients) _scroll.jumpTo(_scroll.position.maxScrollExtent);
      });
    } catch (e) {
      if (mounted) setState(() => _text = describeError(e));
    } finally {
      if (mounted) setState(() => _loading = false);
    }
  }

  @override
  Widget build(BuildContext context) => Scaffold(
        appBar: AppBar(
          titleSpacing: 0,
          title: Text('Logs: ${widget.container}', maxLines: 1, overflow: TextOverflow.ellipsis),
          actions: [
            PopupMenuButton<int>(
              tooltip: 'Lines',
              initialValue: _lines,
              icon: const Icon(Icons.format_list_numbered),
              onSelected: (n) {
                _lines = n;
                _load();
              },
              itemBuilder: (_) => [for (final n in const [100, 300, 1000]) PopupMenuItem(value: n, child: Text('Last $n lines'))],
            ),
            IconButton(
              tooltip: 'Copy',
              icon: const Icon(Icons.copy),
              onPressed: () {
                Clipboard.setData(ClipboardData(text: _text));
                showMessage(context, 'Logs copied.');
              },
            ),
            IconButton(tooltip: 'Refresh', onPressed: _loading ? null : _load, icon: const Icon(Icons.refresh)),
          ],
        ),
        body: _loading && _text.isEmpty
            ? const Center(child: CircularProgressIndicator())
            : Container(
                color: Hd.sunken(context),
                child: SingleChildScrollView(
                  controller: _scroll,
                  padding: const EdgeInsets.fromLTRB(12, 10, 12, 40),
                  child: SelectableText(_text, style: Hd.monoStyle(context, size: 11.5)),
                ),
              ),
      );
}
