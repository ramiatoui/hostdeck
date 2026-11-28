import 'package:flutter/material.dart';

import '../models.dart';
import '../sessions.dart';
import 'computer_actions.dart';
import 'pair_screen.dart';
import 'prompts.dart';
import 'scope.dart';
import 'server_form.dart';
import 'target_screen.dart';
import 'theme.dart';

const appVersion = '0.5.0';

class HomeScreen extends StatefulWidget {
  const HomeScreen({super.key});

  @override
  State<HomeScreen> createState() => _HomeScreenState();
}

class _HomeScreenState extends State<HomeScreen> {
  final _search = TextEditingController();
  bool _searching = false;

  @override
  void dispose() {
    _search.dispose();
    super.dispose();
  }

  void _open(Target t) => Navigator.of(context).push(MaterialPageRoute(builder: (_) => TargetScreen(target: t)));

  Future<void> _addSheet() async {
    final scope = AppScope.of(context);
    final choice = await showModalBottomSheet<String>(
      context: context,
      showDragHandle: true,
      builder: (ctx) => SafeArea(
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            ListTile(
              leading: const Icon(Icons.dns_outlined),
              title: const Text('Add a server'),
              subtitle: const Text('Any machine you reach over SSH'),
              onTap: () => Navigator.of(ctx).pop('server'),
            ),
            ListTile(
              leading: const Icon(Icons.qr_code_scanner),
              title: const Text('Pair with a computer'),
              subtitle: const Text('Use your own computer from this phone'),
              onTap: () => Navigator.of(ctx).pop('pair'),
            ),
            if (scope.store.computers.isNotEmpty)
              ListTile(
                leading: const Icon(Icons.download_outlined),
                title: const Text('Copy servers from a computer'),
                subtitle: const Text('With their saved passwords and keys'),
                onTap: () => Navigator.of(ctx).pop('copy'),
              ),
            const SizedBox(height: 8),
          ],
        ),
      ),
    );
    if (!mounted || choice == null) return;
    switch (choice) {
      case 'server':
        await Navigator.of(context).push(MaterialPageRoute(builder: (_) => const ServerForm()));
      case 'pair':
        await Navigator.of(context).push(MaterialPageRoute(builder: (_) => const PairScreen()));
      case 'copy':
        final computers = scope.store.computers;
        final c = computers.length == 1 ? computers.first : await _pickComputer(computers);
        if (c != null && mounted) await copyServersFrom(context, c);
    }
  }

  Future<Computer?> _pickComputer(List<Computer> computers) => showDialog<Computer>(
        context: context,
        builder: (ctx) => SimpleDialog(
          title: const Text('Copy servers from'),
          children: [for (final c in computers) SimpleDialogOption(onPressed: () => Navigator.of(ctx).pop(c), child: Text(c.name))],
        ),
      );

  Future<void> _actions(Target t) async {
    final scope = AppScope.of(context);
    final connected = scope.sessions.isConnected(t.id);
    final choice = await showModalBottomSheet<String>(
      context: context,
      showDragHandle: true,
      builder: (ctx) => SafeArea(
        child: Column(mainAxisSize: MainAxisSize.min, children: [
          Padding(
            padding: const EdgeInsets.fromLTRB(20, 0, 20, 8),
            child: Row(children: [Expanded(child: Text(t.name, style: Theme.of(ctx).textTheme.titleMedium))]),
          ),
          if (connected) ListTile(leading: const Icon(Icons.link_off), title: const Text('Disconnect'), onTap: () => Navigator.of(ctx).pop('disconnect')),
          if (t is Server) ...[
            ListTile(leading: const Icon(Icons.edit_outlined), title: const Text('Edit'), onTap: () => Navigator.of(ctx).pop('edit')),
            ListTile(leading: const Icon(Icons.copy_outlined), title: const Text('Duplicate'), onTap: () => Navigator.of(ctx).pop('duplicate')),
            ListTile(leading: Icon(Icons.delete_outline, color: Hd.bad(ctx)), title: Text('Delete', style: TextStyle(color: Hd.bad(ctx))), onTap: () => Navigator.of(ctx).pop('delete')),
          ],
          if (t is Computer) ...[
            ListTile(leading: const Icon(Icons.download_outlined), title: const Text('Copy servers from this computer'), onTap: () => Navigator.of(ctx).pop('copy')),
            ListTile(leading: Icon(Icons.link_off, color: Hd.bad(ctx)), title: Text('Forget this computer', style: TextStyle(color: Hd.bad(ctx))), onTap: () => Navigator.of(ctx).pop('forget')),
          ],
          const SizedBox(height: 8),
        ]),
      ),
    );
    if (!mounted || choice == null) return;
    switch (choice) {
      case 'disconnect':
        scope.sessions.disconnect(t.id);
      case 'edit':
        await Navigator.of(context).push(MaterialPageRoute(builder: (_) => ServerForm(server: t as Server)));
      case 'duplicate':
        await Navigator.of(context).push(MaterialPageRoute(builder: (_) => ServerForm(server: t as Server, duplicate: true)));
      case 'delete':
        if (await confirm(context, title: 'Delete ${t.name}?', text: 'Its saved password and key are deleted from this phone too.', action: 'Delete', danger: true)) {
          scope.sessions.disconnect(t.id);
          await scope.store.deleteServer(t.id);
        }
      case 'copy':
        await copyServersFrom(context, t as Computer);
      case 'forget':
        if (await confirm(context,
            title: 'Forget ${t.name}?',
            text: 'This phone stops using it. To remove the phone on the computer too, open Phone access there and choose Remove.',
            action: 'Forget',
            danger: true)) {
          scope.sessions.disconnect(t.id);
          await scope.store.forgetComputer(t.id);
        }
    }
  }

  Future<void> _menu(String v) async {
    final store = AppScope.of(context).store;
    if (v == 'name') {
      final name = await askText(context, title: 'Name of this phone', label: 'Shown on your computer when you pair', initial: store.phoneName, action: 'Save');
      if (name != null) await store.setPhoneName(name);
    } else if (v == 'about') {
      showAboutDialog(
        context: context,
        applicationName: 'Hostdeck',
        applicationVersion: appVersion,
        applicationIcon: const BrandMark(size: 36),
        children: const [
          Text('Run commands, use a terminal and manage files on your servers and your own computer. Everything stays on this phone: no account, no cloud.'),
          SizedBox(height: 12),
          SelectableText('ramiatoui.com/hostdeck/docs'),
        ],
      );
    }
  }

  @override
  Widget build(BuildContext context) {
    final scope = AppScope.of(context);
    return Scaffold(
      appBar: AppBar(
        titleSpacing: 16,
        title: _searching
            ? TextField(
                controller: _search,
                autofocus: true,
                decoration: const InputDecoration(hintText: 'Find a server', border: InputBorder.none),
                onChanged: (_) => setState(() {}),
              )
            : const Row(children: [BrandMark(), SizedBox(width: 12), Text('Hostdeck')]),
        actions: [
          IconButton(
            tooltip: _searching ? 'Close search' : 'Find a server',
            icon: Icon(_searching ? Icons.close : Icons.search),
            onPressed: () => setState(() {
              _searching = !_searching;
              if (!_searching) _search.clear();
            }),
          ),
          PopupMenuButton<String>(
            onSelected: _menu,
            itemBuilder: (_) => const [
              PopupMenuItem(value: 'name', child: Text('Name of this phone')),
              PopupMenuItem(value: 'about', child: Text('About Hostdeck')),
            ],
          ),
        ],
      ),
      floatingActionButton: FloatingActionButton(tooltip: 'Add', onPressed: _addSheet, child: const Icon(Icons.add)),
      body: ListenableBuilder(
        listenable: Listenable.merge([scope.store, scope.sessions]),
        builder: (context, _) {
          final store = scope.store;
          if (!store.loaded) return const SizedBox.shrink();
          if (store.servers.isEmpty && store.computers.isEmpty) return _EmptyState(onAdd: _addSheet);
          final q = _search.text.trim().toLowerCase();
          bool match(Target t) => q.isEmpty || '${t.name} ${t.subtitle} ${t is Server ? t.group : ''}'.toLowerCase().contains(q);
          final computers = store.computers.where(match).toList();
          final servers = store.servers.where(match).toList()..sort((a, b) => a.name.toLowerCase().compareTo(b.name.toLowerCase()));
          final groups = <String, List<Server>>{};
          for (final s in servers) {
            groups.putIfAbsent(s.group, () => []).add(s);
          }
          final keys = groups.keys.toList()
            ..sort((a, b) {
              if (a.isEmpty) return 1;
              if (b.isEmpty) return -1;
              return a.toLowerCase().compareTo(b.toLowerCase());
            });
          final children = <Widget>[];
          if (computers.isNotEmpty) {
            children.add(const _Header('Your computers'));
            for (final c in computers) {
              children.add(TargetTile(target: c, onTap: () => _open(c), onLongPress: () => _actions(c)));
            }
          }
          for (final g in keys) {
            children.add(_Header(g.isEmpty ? (keys.length == 1 && computers.isEmpty ? 'Servers' : 'Other servers') : g));
            for (final s in groups[g]!) {
              children.add(TargetTile(target: s, onTap: () => _open(s), onLongPress: () => _actions(s)));
            }
          }
          if (children.isEmpty) {
            children.add(Padding(padding: const EdgeInsets.all(32), child: Text('Nothing matches “${_search.text}”.', textAlign: TextAlign.center)));
          }
          children.add(const SizedBox(height: 96));
          return ListView(padding: const EdgeInsets.only(top: 4), children: children);
        },
      ),
    );
  }
}

class _Header extends StatelessWidget {
  const _Header(this.text);
  final String text;

  @override
  Widget build(BuildContext context) => Padding(
        padding: const EdgeInsets.fromLTRB(20, 18, 20, 6),
        child: Text(text, style: TextStyle(color: Hd.muted(context), fontSize: 13, fontWeight: FontWeight.w600)),
      );
}

class TargetTile extends StatelessWidget {
  const TargetTile({super.key, required this.target, required this.onTap, this.onLongPress});

  final Target target;
  final VoidCallback onTap;
  final VoidCallback? onLongPress;

  @override
  Widget build(BuildContext context) {
    final scope = AppScope.of(context);
    final live = scope.sessions.of(target);
    final c = Theme.of(context).colorScheme;
    final connected = live.connected;
    final connecting = live.state == LinkState.connecting;
    final icon = target is Computer
        ? ((target as Computer).isWindows ? Icons.desktop_windows_outlined : Icons.laptop_outlined)
        : Icons.dns_outlined;
    String? status;
    if (connected) status = live.via == 'relay' ? 'Connected through tunnel' : 'Connected';
    if (connecting) status = 'Connecting…';
    return Padding(
      padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 3),
      child: Material(
        color: c.surfaceContainer,
        borderRadius: BorderRadius.circular(14),
        child: InkWell(
          borderRadius: BorderRadius.circular(14),
          onTap: onTap,
          onLongPress: onLongPress,
          child: Padding(
            padding: const EdgeInsets.fromLTRB(14, 12, 8, 12),
            child: Row(children: [
              Stack(clipBehavior: Clip.none, children: [
                Container(
                  width: 42,
                  height: 42,
                  decoration: BoxDecoration(color: c.surfaceContainerHigh, borderRadius: BorderRadius.circular(11)),
                  child: Icon(icon, size: 22, color: connected ? c.primary : Hd.muted(context)),
                ),
                if (connected || connecting)
                  Positioned(
                    right: -2,
                    bottom: -2,
                    child: Container(
                      width: 12,
                      height: 12,
                      decoration: BoxDecoration(
                        color: connected ? Hd.ok(context) : Hd.warn,
                        shape: BoxShape.circle,
                        border: Border.all(color: c.surfaceContainer, width: 2),
                      ),
                    ),
                  ),
              ]),
              const SizedBox(width: 14),
              Expanded(
                child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                  Text(target.name, maxLines: 1, overflow: TextOverflow.ellipsis, style: const TextStyle(fontSize: 16, fontWeight: FontWeight.w600)),
                  const SizedBox(height: 2),
                  Text(
                    status ?? target.subtitle,
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: status != null
                        ? TextStyle(fontSize: 13, color: connected ? Hd.ok(context) : Hd.muted(context))
                        : Hd.monoStyle(context, size: 12.5, color: Hd.muted(context)),
                  ),
                ]),
              ),
              IconButton(
                tooltip: 'More',
                icon: Icon(Icons.more_vert, color: Hd.muted(context)),
                onPressed: onLongPress,
              ),
            ]),
          ),
        ),
      ),
    );
  }
}

class _EmptyState extends StatelessWidget {
  const _EmptyState({required this.onAdd});
  final VoidCallback onAdd;

  @override
  Widget build(BuildContext context) {
    final c = Theme.of(context).colorScheme;
    return ListView(
      padding: const EdgeInsets.fromLTRB(24, 32, 24, 120),
      children: [
        const Center(child: BrandMark(size: 56)),
        const SizedBox(height: 24),
        Text('Your servers, in your pocket', textAlign: TextAlign.center, style: Theme.of(context).textTheme.headlineSmall?.copyWith(fontWeight: FontWeight.w600)),
        const SizedBox(height: 10),
        Text(
          'Add a server to run commands, open a terminal and edit files over SSH. Pair with Hostdeck on your computer to use the computer too, or to copy your servers over.',
          textAlign: TextAlign.center,
          style: TextStyle(color: Hd.muted(context), height: 1.5),
        ),
        const SizedBox(height: 28),
        FilledButton.icon(
          onPressed: () => Navigator.of(context).push(MaterialPageRoute(builder: (_) => const PairScreen())),
          icon: const Icon(Icons.qr_code_scanner),
          label: const Text('Pair with your computer'),
          style: FilledButton.styleFrom(minimumSize: const Size.fromHeight(50)),
        ),
        const SizedBox(height: 10),
        OutlinedButton.icon(
          onPressed: () => Navigator.of(context).push(MaterialPageRoute(builder: (_) => const ServerForm())),
          icon: const Icon(Icons.dns_outlined),
          label: const Text('Add a server'),
          style: OutlinedButton.styleFrom(minimumSize: const Size.fromHeight(50), side: BorderSide(color: c.outline)),
        ),
      ],
    );
  }
}
