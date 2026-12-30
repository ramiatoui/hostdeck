import 'dart:async';
import 'dart:convert';

import 'package:dartssh2/dartssh2.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:xterm/xterm.dart';

import '../models.dart';
import '../ssh/connector.dart';
import 'run_tab.dart' show shellQuote;
import 'scope.dart';
import 'theme.dart';

const terminalTheme = TerminalTheme(
  cursor: Color(0xFFF2B950),
  selection: Color(0x66F2B950),
  foreground: Color(0xFFDFE5EE),
  background: Color(0xFF0D1219),
  black: Color(0xFF1B2433),
  red: Color(0xFFEF6A6A),
  green: Color(0xFF6FCF97),
  yellow: Color(0xFFF2B950),
  blue: Color(0xFF8FB4FF),
  magenta: Color(0xFFC792EA),
  cyan: Color(0xFF7FD4E6),
  white: Color(0xFFDFE5EE),
  brightBlack: Color(0xFF5D6A80),
  brightRed: Color(0xFFFF8A8A),
  brightGreen: Color(0xFF8FE3B0),
  brightYellow: Color(0xFFFFD27F),
  brightBlue: Color(0xFFAECBFF),
  brightMagenta: Color(0xFFDDB3F5),
  brightCyan: Color(0xFFA5E6F2),
  brightWhite: Color(0xFFFFFFFF),
  searchHitBackground: Color(0xFFF2B950),
  searchHitBackgroundCurrent: Color(0xFF6FCF97),
  searchHitForeground: Color(0xFF0D1219),
);

enum _TermState { idle, starting, open, ended, failed }

class TerminalTab extends StatefulWidget {
  const TerminalTab({super.key, required this.target, required this.active, this.command});

  /// Run this command in the terminal instead of the user's shell (for
  /// example a shell inside a Docker container).
  final String? command;
  final Target target;
  final bool active;

  @override
  State<TerminalTab> createState() => _TerminalTabState();
}

class _TerminalTabState extends State<TerminalTab> with AutomaticKeepAliveClientMixin {
  final terminal = Terminal(maxLines: 5000);
  final controller = TerminalController();
  final focus = FocusNode();
  SSHSession? _session;
  _TermState _state = _TermState.idle;
  String _error = '';
  bool _ctrl = false;
  bool _alt = false;
  StreamSubscription<String>? _out;
  StreamSubscription<String>? _err;

  @override
  bool get wantKeepAlive => true;

  @override
  void initState() {
    super.initState();
    terminal.onOutput = _send;
    terminal.onResize = (w, h, pw, ph) => _session?.resizeTerminal(w, h, pw, ph);
    if (widget.active) WidgetsBinding.instance.addPostFrameCallback((_) => _start());
  }

  @override
  void didUpdateWidget(TerminalTab old) {
    super.didUpdateWidget(old);
    if (widget.active && _state == _TermState.idle) _start();
    if (widget.active && !old.active) focus.requestFocus();
  }

  @override
  void dispose() {
    _out?.cancel();
    _err?.cancel();
    _session?.close();
    controller.dispose();
    focus.dispose();
    super.dispose();
  }

  void _send(String data) {
    var out = data;
    // Ctrl and Alt from the key bar apply to the next typed character.
    if (_ctrl && out.length == 1) {
      final code = out.toLowerCase().codeUnitAt(0);
      if (code >= 97 && code <= 122) {
        out = String.fromCharCode(code - 96);
      } else if (code >= 91 && code <= 95) {
        out = String.fromCharCode(code - 64);
      }
      setState(() => _ctrl = false);
    }
    if (_alt && out.isNotEmpty) {
      out = '\x1b$out';
      setState(() => _alt = false);
    }
    _session?.write(utf8.encode(out));
  }

  Future<void> _start() async {
    if (_state == _TermState.starting) return;
    setState(() {
      _state = _TermState.starting;
      _error = '';
    });
    try {
      final live = await AppScope.of(context).sessions.connect(widget.target);
      final pty = SSHPtyConfig(width: terminal.viewWidth, height: terminal.viewHeight);
      final command = widget.command;
      final session = command == null ? await live.client.shell(pty: pty) : await live.client.execute(command, pty: pty);
      _session = session;
      terminal.buffer.clear();
      terminal.buffer.setCursor(0, 0);
      _out = session.stdout.cast<List<int>>().transform(const Utf8Decoder(allowMalformed: true)).listen(terminal.write);
      _err = session.stderr.cast<List<int>>().transform(const Utf8Decoder(allowMalformed: true)).listen(terminal.write);
      final t = widget.target;
      if (command == null && t is Server && t.startDir.isNotEmpty) {
        session.write(utf8.encode('cd ${shellQuote(t.startDir)}\n'));
      }
      session.done.whenComplete(() {
        if (!mounted || _session != session) return;
        terminal.write('\r\n');
        setState(() => _state = _TermState.ended);
      });
      if (!mounted) return;
      setState(() => _state = _TermState.open);
      focus.requestFocus();
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _state = _TermState.failed;
        _error = describeError(e);
      });
    }
  }

  void _key(TerminalKey key) {
    terminal.keyInput(key, ctrl: _ctrl, alt: _alt);
    if (_ctrl || _alt) {
      setState(() {
        _ctrl = false;
        _alt = false;
      });
    }
  }

  Future<void> _paste() async {
    final data = await Clipboard.getData(Clipboard.kTextPlain);
    final text = data?.text;
    if (text != null && text.isNotEmpty) terminal.paste(text);
  }

  @override
  Widget build(BuildContext context) {
    super.build(context);
    return Container(
      color: terminalTheme.background,
      child: Column(children: [
        Expanded(
          child: Stack(children: [
            TerminalView(
              terminal,
              controller: controller,
              focusNode: focus,
              autofocus: widget.active,
              theme: terminalTheme,
              padding: const EdgeInsets.all(6),
              textStyle: const TerminalStyle(fontFamily: 'IBMPlexMono', fontSize: 13),
              keyboardType: TextInputType.visiblePassword,
              deleteDetection: true,
            ),
            if (_state != _TermState.open) Positioned.fill(child: _overlay(context)),
          ]),
        ),
        TerminalKeyBar(
          ctrl: _ctrl,
          alt: _alt,
          onCtrl: () => setState(() => _ctrl = !_ctrl),
          onAlt: () => setState(() => _alt = !_alt),
          onKey: _key,
          onText: (s) => terminal.textInput(s),
          onPaste: _paste,
          onKeyboard: () {
            if (focus.hasFocus) {
              SystemChannels.textInput.invokeMethod('TextInput.show');
            } else {
              focus.requestFocus();
            }
          },
        ),
      ]),
    );
  }

  Widget _overlay(BuildContext context) {
    final Widget child;
    switch (_state) {
      case _TermState.idle:
      case _TermState.starting:
        child = const SizedBox(width: 28, height: 28, child: CircularProgressIndicator(strokeWidth: 2.6));
      case _TermState.ended:
        child = Column(mainAxisSize: MainAxisSize.min, children: [
          const Text('The session ended.', style: TextStyle(color: Colors.white70)),
          const SizedBox(height: 12),
          FilledButton(onPressed: _start, child: const Text('Start a new session')),
        ]);
      case _TermState.failed:
        child = Column(mainAxisSize: MainAxisSize.min, children: [
          Text(_error, textAlign: TextAlign.center, style: const TextStyle(color: Colors.white70)),
          const SizedBox(height: 12),
          FilledButton(onPressed: _start, child: const Text('Try again')),
        ]);
      case _TermState.open:
        child = const SizedBox.shrink();
    }
    return Container(
      color: _state == _TermState.ended ? Colors.black45 : terminalTheme.background,
      alignment: Alignment.center,
      padding: const EdgeInsets.all(24),
      child: child,
    );
  }
}

/// Keys a phone keyboard does not have.
class TerminalKeyBar extends StatelessWidget {
  const TerminalKeyBar({super.key, 
    required this.ctrl,
    required this.alt,
    required this.onCtrl,
    required this.onAlt,
    required this.onKey,
    required this.onText,
    required this.onPaste,
    required this.onKeyboard,
  });

  final bool ctrl;
  final bool alt;
  final VoidCallback onCtrl;
  final VoidCallback onAlt;
  final void Function(TerminalKey) onKey;
  final void Function(String) onText;
  final VoidCallback onPaste;
  final VoidCallback onKeyboard;

  @override
  Widget build(BuildContext context) {
    final c = Theme.of(context).colorScheme;
    Widget key(String label, VoidCallback onTap, {bool on = false, IconData? icon, String? tip}) => Padding(
          padding: const EdgeInsets.symmetric(horizontal: 2.5),
          child: Material(
            color: on ? c.primary : const Color(0xFF222C3D),
            borderRadius: BorderRadius.circular(7),
            child: InkWell(
              borderRadius: BorderRadius.circular(7),
              onTap: () {
                HapticFeedback.selectionClick();
                onTap();
              },
              child: Container(
                constraints: const BoxConstraints(minWidth: 40),
                height: 38,
                alignment: Alignment.center,
                padding: const EdgeInsets.symmetric(horizontal: 10),
                child: icon != null
                    ? Icon(icon, size: 18, color: on ? c.onPrimary : const Color(0xFFDFE5EE), semanticLabel: tip)
                    : Text(label, style: TextStyle(fontFamily: Hd.mono, fontSize: 13.5, fontWeight: FontWeight.w500, color: on ? c.onPrimary : const Color(0xFFDFE5EE))),
              ),
            ),
          ),
        );
    return Container(
      color: const Color(0xFF161E2B),
      padding: const EdgeInsets.symmetric(vertical: 6),
      child: SafeArea(
        top: false,
        child: SizedBox(
          height: 38,
          child: ListView(
            scrollDirection: Axis.horizontal,
            padding: const EdgeInsets.symmetric(horizontal: 4),
            children: [
              key('', onKeyboard, icon: Icons.keyboard_outlined, tip: 'Keyboard'),
              key('Esc', () => onKey(TerminalKey.escape)),
              key('Tab', () => onKey(TerminalKey.tab)),
              key('Ctrl', onCtrl, on: ctrl),
              key('Alt', onAlt, on: alt),
              key('', () => onKey(TerminalKey.arrowUp), icon: Icons.keyboard_arrow_up, tip: 'Up'),
              key('', () => onKey(TerminalKey.arrowDown), icon: Icons.keyboard_arrow_down, tip: 'Down'),
              key('', () => onKey(TerminalKey.arrowLeft), icon: Icons.keyboard_arrow_left, tip: 'Left'),
              key('', () => onKey(TerminalKey.arrowRight), icon: Icons.keyboard_arrow_right, tip: 'Right'),
              key('|', () => onText('|')),
              key('/', () => onText('/')),
              key('-', () => onText('-')),
              key('~', () => onText('~')),
              key('Home', () => onKey(TerminalKey.home)),
              key('End', () => onKey(TerminalKey.end)),
              key('PgUp', () => onKey(TerminalKey.pageUp)),
              key('PgDn', () => onKey(TerminalKey.pageDown)),
              key('', onPaste, icon: Icons.content_paste, tip: 'Paste'),
            ],
          ),
        ),
      ),
    );
  }
}
