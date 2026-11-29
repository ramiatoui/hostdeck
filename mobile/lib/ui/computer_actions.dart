import 'package:flutter/material.dart';

import '../models.dart';
import '../ssh/connector.dart';
import 'scope.dart';
import 'theme.dart';

/// Copy the server list (with saved passwords and keys) from a paired
/// computer. The computer asks its owner to allow it.
Future<void> copyServersFrom(BuildContext context, Computer computer) async {
  final scope = AppScope.of(context);
  final status = ValueNotifier<String>('Connecting to ${computer.name}…');
  var open = true;
  showDialog<void>(
    context: context,
    barrierDismissible: false,
    builder: (ctx) => PopScope(
      canPop: false,
      child: AlertDialog(
        content: ValueListenableBuilder<String>(
          valueListenable: status,
          builder: (ctx, text, _) => Row(children: [
            const SizedBox(width: 22, height: 22, child: CircularProgressIndicator(strokeWidth: 2.4)),
            const SizedBox(width: 18),
            Expanded(child: Text(text)),
          ]),
        ),
      ),
    ),
  ).whenComplete(() => open = false);
  void close() {
    if (open && context.mounted) Navigator.of(context, rootNavigator: true).pop();
  }

  try {
    final live = await scope.sessions.connect(computer);
    status.value = 'Allow it on ${computer.name}: your computer is asking whether to copy your servers to this phone.';
    final payload = await runJson(live.client, 'hostdeck:servers');
    final r = await scope.store.importFromComputer(payload, viaComputerId: computer.id);
    close();
    if (context.mounted) {
      final total = r.added + r.updated;
      showMessage(
        context,
        total == 0
            ? '${computer.name} has no servers yet.'
            : 'Copied ${r.added} new server${r.added == 1 ? '' : 's'}${r.updated > 0 ? ' and updated ${r.updated}' : ''}.',
      );
    }
  } catch (e) {
    close();
    if (context.mounted) showMessage(context, describeError(e), error: true);
  }
}
