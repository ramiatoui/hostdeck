import 'package:flutter/material.dart';
import 'package:mobile_scanner/mobile_scanner.dart';

import '../models.dart';
import '../ssh/connector.dart';
import '../ssh/pairing.dart';
import 'computer_actions.dart';
import 'prompts.dart';
import 'scope.dart';
import 'theme.dart';

/// Pair with Hostdeck on a computer by scanning the QR code it shows under
/// Phone access → Pair a phone.
class PairScreen extends StatefulWidget {
  const PairScreen({super.key, this.scanner = true});

  /// Tests turn the camera off.
  final bool scanner;

  @override
  State<PairScreen> createState() => _PairScreenState();
}

enum _Step { scan, working, done, failed }

class _PairScreenState extends State<PairScreen> {
  MobileScannerController? _camera;
  late final TextEditingController _name;
  _Step _step = _Step.scan;
  String _status = '';
  String? _scanError;
  Computer? _computer;

  @override
  void initState() {
    super.initState();
    _name = TextEditingController();
    if (widget.scanner) _camera = MobileScannerController(formats: const [BarcodeFormat.qrCode]);
  }

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    if (_name.text.isEmpty) _name.text = AppScope.of(context).store.phoneName;
  }

  @override
  void dispose() {
    _camera?.dispose();
    _name.dispose();
    super.dispose();
  }

  void _onDetect(BarcodeCapture capture) {
    if (_step != _Step.scan) return;
    for (final b in capture.barcodes) {
      final v = b.rawValue;
      if (v != null && v.isNotEmpty) {
        _start(v);
        return;
      }
    }
  }

  Future<void> _paste() async {
    final link = await askText(context, title: 'Pairing link', label: 'hostdeck://pair?d=…', action: 'Pair', mono: true);
    if (link != null && link.trim().isNotEmpty) _start(link);
  }

  Future<void> _start(String link) async {
    final PairPayload payload;
    try {
      payload = PairPayload.parse(link);
    } on FormatException catch (e) {
      setState(() => _scanError = e.message);
      return;
    }
    final scope = AppScope.of(context);
    await _camera?.stop();
    setState(() {
      _step = _Step.working;
      _scanError = null;
      _status = 'Connecting to ${payload.name}…';
    });
    try {
      await scope.store.setPhoneName(_name.text);
      final key = await scope.store.phoneKey();
      final computer = await scope.sessions.connector.pair(payload, key, scope.store.phoneName, onStatus: (s) {
        if (mounted) setState(() => _status = s);
      });
      await scope.store.saveComputer(computer);
      if (!mounted) return;
      setState(() {
        _computer = computer;
        _step = _Step.done;
      });
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _step = _Step.failed;
        _status = describeError(e);
      });
    }
  }

  Future<void> _retry() async {
    setState(() {
      _step = _Step.scan;
      _status = '';
    });
    await _camera?.start();
  }

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      appBar: AppBar(title: const Text('Pair with a computer')),
      body: SafeArea(
        child: switch (_step) {
          _Step.scan => _scanView(context),
          _Step.working => _progress(context),
          _Step.done => _done(context),
          _Step.failed => _failed(context),
        },
      ),
    );
  }

  Widget _scanView(BuildContext context) {
    final c = Theme.of(context).colorScheme;
    return ListView(
      padding: const EdgeInsets.fromLTRB(20, 8, 20, 24),
      children: [
        Text(
          'On your computer, open Hostdeck → Phone access, turn it on and choose “Pair a phone”. Then scan the code. Your phone needs to be on the same network for pairing.',
          style: TextStyle(color: Hd.muted(context), height: 1.5),
        ),
        const SizedBox(height: 16),
        AspectRatio(
          aspectRatio: 1,
          child: ClipRRect(
            borderRadius: BorderRadius.circular(18),
            child: Container(
              color: Colors.black,
              child: Stack(fit: StackFit.expand, children: [
                if (_camera != null)
                  MobileScanner(
                    controller: _camera,
                    onDetect: _onDetect,
                    errorBuilder: (ctx, error) => _cameraError(ctx, error),
                  )
                else
                  const Center(child: Icon(Icons.qr_code_2, size: 96, color: Colors.white24)),
                IgnorePointer(
                  child: Center(
                    child: FractionallySizedBox(
                      widthFactor: 0.66,
                      heightFactor: 0.66,
                      child: DecoratedBox(
                        decoration: BoxDecoration(
                          border: Border.all(color: c.primary, width: 3),
                          borderRadius: BorderRadius.circular(16),
                        ),
                      ),
                    ),
                  ),
                ),
              ]),
            ),
          ),
        ),
        if (_scanError != null)
          Padding(
            padding: const EdgeInsets.only(top: 12),
            child: Text(_scanError!, style: TextStyle(color: Hd.bad(context))),
          ),
        const SizedBox(height: 18),
        TextField(
          controller: _name,
          decoration: fieldDecoration(context, 'Name of this phone', helper: 'Your computer shows this name when it asks you to allow the phone.'),
        ),
        const SizedBox(height: 6),
        Align(
          alignment: Alignment.centerLeft,
          child: TextButton.icon(onPressed: _paste, icon: const Icon(Icons.link), label: const Text('Paste a pairing link instead')),
        ),
      ],
    );
  }

  Widget _cameraError(BuildContext context, MobileScannerException error) {
    final denied = error.errorCode == MobileScannerErrorCode.permissionDenied;
    return Center(
      child: Padding(
        padding: const EdgeInsets.all(24),
        child: Text(
          denied
              ? 'Hostdeck needs the camera to scan the pairing code. Allow it in Android settings, or paste the link instead.'
              : 'The camera could not start. Paste the pairing link instead.',
          textAlign: TextAlign.center,
          style: const TextStyle(color: Colors.white70),
        ),
      ),
    );
  }

  Widget _progress(BuildContext context) => Center(
        child: Padding(
          padding: const EdgeInsets.all(32),
          child: Column(mainAxisSize: MainAxisSize.min, children: [
            const SizedBox(width: 44, height: 44, child: CircularProgressIndicator(strokeWidth: 3)),
            const SizedBox(height: 24),
            Text(_status, textAlign: TextAlign.center, style: Theme.of(context).textTheme.titleMedium),
            const SizedBox(height: 10),
            if (_status.startsWith('Approve'))
              Text('Your computer shows a question with this phone’s name. Choose Allow there.',
                  textAlign: TextAlign.center, style: TextStyle(color: Hd.muted(context))),
          ]),
        ),
      );

  Widget _done(BuildContext context) {
    final computer = _computer!;
    return ListView(padding: const EdgeInsets.all(24), children: [
      const SizedBox(height: 24),
      Icon(Icons.check_circle, size: 64, color: Hd.ok(context)),
      const SizedBox(height: 18),
      Text('Paired with ${computer.name}', textAlign: TextAlign.center, style: Theme.of(context).textTheme.headlineSmall?.copyWith(fontWeight: FontWeight.w600)),
      const SizedBox(height: 10),
      Text(
        computer.relay != null
            ? 'You can use it on this network, and from anywhere through ${computer.relay!.host}.'
            : 'You can use it while your phone is on the same network. To reach it from anywhere, choose a server under “From anywhere” in Phone access on the computer.',
        textAlign: TextAlign.center,
        style: TextStyle(color: Hd.muted(context), height: 1.5),
      ),
      const SizedBox(height: 28),
      FilledButton.icon(
        onPressed: () => copyServersFrom(context, computer),
        icon: const Icon(Icons.download_outlined),
        label: const Text('Copy my servers from this computer'),
        style: FilledButton.styleFrom(minimumSize: const Size.fromHeight(50)),
      ),
      const SizedBox(height: 10),
      OutlinedButton(
        onPressed: () => Navigator.of(context).pop(),
        style: OutlinedButton.styleFrom(minimumSize: const Size.fromHeight(50)),
        child: const Text('Done'),
      ),
    ]);
  }

  Widget _failed(BuildContext context) => ListView(padding: const EdgeInsets.all(24), children: [
        const SizedBox(height: 24),
        Icon(Icons.error_outline, size: 56, color: Hd.bad(context)),
        const SizedBox(height: 18),
        Text('Pairing did not work', textAlign: TextAlign.center, style: Theme.of(context).textTheme.titleLarge),
        const SizedBox(height: 10),
        Text(_status, textAlign: TextAlign.center, style: TextStyle(color: Hd.muted(context), height: 1.5)),
        const SizedBox(height: 28),
        FilledButton(
          onPressed: _retry,
          style: FilledButton.styleFrom(minimumSize: const Size.fromHeight(50)),
          child: const Text('Scan again'),
        ),
      ]);
}
