import 'package:flutter/material.dart';

import '../models.dart';
import '../sessions.dart';
import '../ssh/health.dart';
import 'computer_actions.dart';
import '../ssh/docker.dart';
import 'docker_tab.dart';
import 'files_tab.dart';
import 'run_tab.dart';
import 'scope.dart';
import 'server_form.dart';
import 'terminal_tab.dart';
import 'theme.dart';

/// One server or computer: Run, Terminal and Files.
class TargetScreen extends StatefulWidget {
  const TargetScreen({super.key, required this.target, this.initialTab = 0, this.autoConnect = true, this.initialResults = const [], this.initialDocker});

  final Target target;
  final List<RunResult> initialResults;

  /// Containers to show from the start (screenshot tests).
  final DockerResult? initialDocker;
  final int initialTab;
  final bool autoConnect;

  @override
  State<TargetScreen> createState() => _TargetScreenState();
}

class _TargetScreenState extends State<TargetScreen> {
  late int _tab = widget.initialTab;
  final _opened = <int>{};

  @override
  void initState() {
    super.initState();
    _opened.add(_tab);
    if (widget.autoConnect) {
      WidgetsBinding.instance.addPostFrameCallback((_) => _connect());
    }
  }

  Future<void> _connect() async {
    if (!mounted) return;
    final sessions = AppScope.of(context).sessions;
    try {
      await sessions.connect(widget.target);
    } catch (_) {
      // The banner shows the error with a Retry button.
    }
  }

  Future<void> _menu(String v) async {
    final scope = AppScope.of(context);
    switch (v) {
      case 'disconnect':
        scope.sessions.disconnect(widget.target.id);
      case 'edit':
        await Navigator.of(context).push(MaterialPageRoute(builder: (_) => ServerForm(server: widget.target as Server)));
        if (mounted) setState(() {});
      case 'copy':
        await copyServersFrom(context, widget.target as Computer);
    }
  }

  @override
  Widget build(BuildContext context) {
    final scope = AppScope.of(context);
    final t = scope.store.target(widget.target.id) ?? widget.target;
    return ListenableBuilder(
      listenable: Listenable.merge([scope.sessions, scope.store]),
      builder: (context, _) {
        final live = scope.sessions.of(t);
        final group = t is Server && t.group.isNotEmpty ? '${t.group} · ' : '';
        // Docker needs a Unix shell; a Windows computer's agent runs cmd.
        final hasDocker = !(t is Computer && t.isWindows);
        return Scaffold(
          appBar: AppBar(
            titleSpacing: 0,
            title: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
              Text(t.name, maxLines: 1, overflow: TextOverflow.ellipsis),
              Text('$group${t.subtitle}', maxLines: 1, overflow: TextOverflow.ellipsis, style: Hd.monoStyle(context, size: 12, color: Hd.muted(context))),
            ]),
            actions: [
              _LinkButton(live: live, onConnect: _connect),
              PopupMenuButton<String>(
                onSelected: _menu,
                itemBuilder: (_) => [
                  if (live.connected) const PopupMenuItem(value: 'disconnect', child: Text('Disconnect')),
                  if (t is Server) const PopupMenuItem(value: 'edit', child: Text('Edit server')),
                  if (t is Computer) const PopupMenuItem(value: 'copy', child: Text('Copy servers from it')),
                ],
              ),
            ],
          ),
          body: Column(children: [
            _Banner(live: live, onRetry: _connect),
            if (live.health != null) HealthStrip(health: live.health!),
            Expanded(
              child: IndexedStack(index: _tab, children: [
                RunTab(target: t, initialResults: widget.initialResults),
                _opened.contains(1) ? TerminalTab(target: t, active: _tab == 1) : const SizedBox.shrink(),
                _opened.contains(2) ? FilesTab(target: t) : const SizedBox.shrink(),
                if (hasDocker) _opened.contains(3) ? DockerTab(target: t, initial: widget.initialDocker) : const SizedBox.shrink(),
              ]),
            ),
          ]),
          bottomNavigationBar: NavigationBar(
            selectedIndex: _tab,
            height: 64,
            labelBehavior: NavigationDestinationLabelBehavior.alwaysShow,
            onDestinationSelected: (i) => setState(() {
              _tab = i;
              _opened.add(i);
            }),
            destinations: [
              const NavigationDestination(icon: Icon(Icons.play_arrow_outlined), selectedIcon: Icon(Icons.play_arrow), label: 'Run'),
              const NavigationDestination(icon: Icon(Icons.terminal_outlined), selectedIcon: Icon(Icons.terminal), label: 'Terminal'),
              const NavigationDestination(icon: Icon(Icons.folder_outlined), selectedIcon: Icon(Icons.folder), label: 'Files'),
              if (hasDocker) const NavigationDestination(icon: Icon(Icons.view_in_ar_outlined), selectedIcon: Icon(Icons.view_in_ar), label: 'Docker'),
            ],
          ),
        );
      },
    );
  }
}

class _LinkButton extends StatelessWidget {
  const _LinkButton({required this.live, required this.onConnect});
  final Live live;
  final VoidCallback onConnect;

  @override
  Widget build(BuildContext context) {
    if (live.state == LinkState.connecting) {
      return const Padding(padding: EdgeInsets.all(14), child: SizedBox(width: 20, height: 20, child: CircularProgressIndicator(strokeWidth: 2.2)));
    }
    if (live.connected) {
      return Tooltip(
        message: live.via == 'relay' ? 'Connected through the tunnel' : 'Connected',
        child: Padding(
          padding: const EdgeInsets.symmetric(horizontal: 8),
          child: Row(mainAxisSize: MainAxisSize.min, children: [
            Container(width: 9, height: 9, decoration: BoxDecoration(color: Hd.ok(context), shape: BoxShape.circle)),
            if (live.via == 'relay') ...[const SizedBox(width: 6), Icon(Icons.cloud_outlined, size: 18, color: Hd.muted(context))],
          ]),
        ),
      );
    }
    return TextButton(onPressed: onConnect, child: const Text('Connect'));
  }
}

class _Banner extends StatelessWidget {
  const _Banner({required this.live, required this.onRetry});
  final Live live;
  final VoidCallback onRetry;

  @override
  Widget build(BuildContext context) {
    final c = Theme.of(context).colorScheme;
    if (live.state == LinkState.connecting) {
      return Container(
        width: double.infinity,
        color: c.surfaceContainer,
        padding: const EdgeInsets.symmetric(horizontal: 16, vertical: 10),
        child: Text(live.message, style: TextStyle(color: Hd.muted(context))),
      );
    }
    if (live.state == LinkState.error || (live.state == LinkState.idle && live.message.isNotEmpty)) {
      final isError = live.state == LinkState.error;
      return Container(
        width: double.infinity,
        color: isError ? Hd.bad(context).withValues(alpha: 0.12) : c.surfaceContainer,
        padding: const EdgeInsets.fromLTRB(16, 8, 8, 8),
        child: Row(children: [
          Icon(isError ? Icons.error_outline : Icons.link_off, size: 20, color: isError ? Hd.bad(context) : Hd.muted(context)),
          const SizedBox(width: 10),
          Expanded(child: Text(live.message, style: TextStyle(color: isError ? Hd.bad(context) : Hd.muted(context)))),
          TextButton(onPressed: onRetry, child: Text(isError ? 'Retry' : 'Connect')),
        ]),
      );
    }
    return const SizedBox.shrink();
  }
}

/// Disk, memory, load and uptime, like the desktop header.
class HealthStrip extends StatelessWidget {
  const HealthStrip({super.key, required this.health});
  final Health health;

  @override
  Widget build(BuildContext context) {
    final items = <Widget>[];
    Widget item(String label, String value, {Color? color, String? tip}) => Tooltip(
          message: tip ?? '',
          child: Padding(
            padding: const EdgeInsets.only(right: 18),
            child: Row(mainAxisSize: MainAxisSize.min, children: [
              Text('$label ', style: TextStyle(color: Hd.muted(context), fontSize: 12.5)),
              Text(value, style: Hd.monoStyle(context, size: 12.5, color: color, weight: FontWeight.w500)),
            ]),
          ),
        );
    final d = health.disk;
    if (d != null) {
      items.add(item('Disk', '${d.percent}%', color: Hd.usage(context, d.percent), tip: '${formatBytes(d.used)} of ${formatBytes(d.total)} on ${d.mount ?? '/'}'));
    }
    final m = health.memory;
    if (m != null) {
      items.add(item('Memory', '${m.percent}%', color: Hd.usage(context, m.percent), tip: '${formatBytes(m.used)} of ${formatBytes(m.total)}'));
    }
    final l = health.load;
    if (l != null) items.add(item('Load', l.first.toStringAsFixed(2), tip: '${l.map((x) => x.toStringAsFixed(2)).join(' ')}${health.cpus != null ? ' on ${health.cpus} CPUs' : ''}'));
    final up = health.uptimeSec;
    if (up != null) items.add(item('Up', formatUptime(up)));
    return Container(
      width: double.infinity,
      decoration: BoxDecoration(border: Border(bottom: BorderSide(color: Hd.line(context)))),
      padding: const EdgeInsets.fromLTRB(16, 6, 0, 8),
      child: SingleChildScrollView(scrollDirection: Axis.horizontal, child: Row(children: items)),
    );
  }
}
