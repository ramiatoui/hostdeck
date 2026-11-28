import 'package:flutter/material.dart';

/// The desktop app's palette: dark slate with an amber accent.
class Hd {
  static const amber = Color(0xFFF2B950);
  static const amberLight = Color(0xFFE9A62B);
  static const ink = Color(0xFF1B2433);
  static const live = Color(0xFF6FCF97);
  static const liveLight = Color(0xFF23995A);
  static const danger = Color(0xFFEF6A6A);
  static const dangerLight = Color(0xFFC94444);
  static const warn = Color(0xFFE9A62B);
  static const mono = 'IBMPlexMono';

  static bool dark(BuildContext c) => Theme.of(c).brightness == Brightness.dark;
  static Color muted(BuildContext c) => Theme.of(c).colorScheme.onSurfaceVariant;
  static Color line(BuildContext c) => Theme.of(c).colorScheme.outlineVariant;
  static Color panel(BuildContext c) => Theme.of(c).colorScheme.surfaceContainer;
  static Color sunken(BuildContext c) => Theme.of(c).colorScheme.surfaceContainerLowest;
  static Color ok(BuildContext c) => dark(c) ? live : liveLight;
  static Color bad(BuildContext c) => dark(c) ? danger : dangerLight;

  static TextStyle monoStyle(BuildContext c, {double size = 13, Color? color, FontWeight? weight}) =>
      TextStyle(fontFamily: mono, fontSize: size, height: 1.45, color: color ?? Theme.of(c).colorScheme.onSurface, fontWeight: weight);

  /// Color for a usage percentage: normal, amber from 80%, red from 90%.
  static Color usage(BuildContext c, int percent) {
    if (percent >= 90) return bad(c);
    if (percent >= 80) return warn;
    return Theme.of(c).colorScheme.onSurface;
  }
}

ThemeData buildTheme(Brightness brightness) {
  final dark = brightness == Brightness.dark;
  final scheme = dark
      ? const ColorScheme(
          brightness: Brightness.dark,
          primary: Hd.amber,
          onPrimary: Hd.ink,
          secondary: Color(0xFF8FB4FF),
          onSecondary: Hd.ink,
          error: Hd.danger,
          onError: Hd.ink,
          surface: Color(0xFF121822),
          onSurface: Color(0xFFDFE5EE),
          onSurfaceVariant: Color(0xFF8C98AB),
          surfaceContainerLowest: Color(0xFF0D1219),
          surfaceContainerLow: Color(0xFF161E2B),
          surfaceContainer: Color(0xFF1B2433),
          surfaceContainerHigh: Color(0xFF222C3D),
          surfaceContainerHighest: Color(0xFF2A3547),
          outline: Color(0xFF3A475E),
          outlineVariant: Color(0xFF2F3B50),
          primaryContainer: Color(0xFF3A3220),
          onPrimaryContainer: Color(0xFFFFE2A8),
          secondaryContainer: Color(0xFF4A3D22),
          onSecondaryContainer: Color(0xFFFFE2A8),
        )
      : const ColorScheme(
          brightness: Brightness.light,
          primary: Hd.amberLight,
          onPrimary: Hd.ink,
          secondary: Color(0xFF3C6FD8),
          onSecondary: Colors.white,
          error: Hd.dangerLight,
          onError: Colors.white,
          surface: Color(0xFFF3F5F8),
          onSurface: Hd.ink,
          onSurfaceVariant: Color(0xFF5A6679),
          surfaceContainerLowest: Color(0xFFF8F9FB),
          surfaceContainerLow: Color(0xFFFAFBFC),
          surfaceContainer: Colors.white,
          surfaceContainerHigh: Color(0xFFEEF1F5),
          surfaceContainerHighest: Color(0xFFE4E8EE),
          outline: Color(0xFFBFC7D3),
          outlineVariant: Color(0xFFD5DBE4),
          primaryContainer: Color(0xFFFFF1D6),
          onPrimaryContainer: Color(0xFF5A3D00),
          secondaryContainer: Color(0xFFFFE7B8),
          onSecondaryContainer: Color(0xFF4A3300),
        );
  final base = ThemeData(
    useMaterial3: true,
    colorScheme: scheme,
    fontFamily: 'IBMPlexSans',
    scaffoldBackgroundColor: scheme.surface,
    visualDensity: VisualDensity.standard,
    splashFactory: InkRipple.splashFactory,
  );
  return base.copyWith(
    appBarTheme: AppBarTheme(
      backgroundColor: scheme.surface,
      foregroundColor: scheme.onSurface,
      surfaceTintColor: Colors.transparent,
      elevation: 0,
      scrolledUnderElevation: 0,
      centerTitle: false,
      titleTextStyle: TextStyle(fontFamily: 'IBMPlexSans', fontSize: 19, fontWeight: FontWeight.w600, color: scheme.onSurface),
    ),
    dividerColor: scheme.outlineVariant,
    floatingActionButtonTheme: FloatingActionButtonThemeData(
      backgroundColor: scheme.primary,
      foregroundColor: scheme.onPrimary,
      elevation: 2,
      shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(16)),
    ),
    snackBarTheme: SnackBarThemeData(
      behavior: SnackBarBehavior.floating,
      backgroundColor: dark ? const Color(0xFF2A3547) : Hd.ink,
      contentTextStyle: const TextStyle(fontFamily: 'IBMPlexSans', color: Colors.white, fontSize: 14),
    ),
  );
}

/// The Hostdeck mark: three stacked hosts, the active one lit.
class BrandMark extends StatelessWidget {
  const BrandMark({super.key, this.size = 22});
  final double size;

  @override
  Widget build(BuildContext context) {
    final c = Theme.of(context).colorScheme;
    Widget bar(Color color) => Container(
          height: size * 0.19,
          decoration: BoxDecoration(color: color, borderRadius: BorderRadius.circular(size * 0.06)),
        );
    return SizedBox(
      width: size,
      height: size,
      child: Padding(
        padding: EdgeInsets.symmetric(vertical: size * 0.1),
        child: Column(
          mainAxisAlignment: MainAxisAlignment.spaceBetween,
          children: [bar(c.outline), bar(c.outline), bar(c.primary)],
        ),
      ),
    );
  }
}

InputDecoration fieldDecoration(BuildContext context, String label, {String? hint, String? helper, Widget? suffix, bool mono = false}) {
  final c = Theme.of(context).colorScheme;
  return InputDecoration(
    labelText: label,
    hintText: hint,
    helperText: helper,
    helperMaxLines: 3,
    suffixIcon: suffix,
    filled: true,
    fillColor: c.surfaceContainer,
    hintStyle: mono ? TextStyle(fontFamily: Hd.mono, color: c.onSurfaceVariant.withValues(alpha: 0.7)) : null,
    border: OutlineInputBorder(borderRadius: BorderRadius.circular(10), borderSide: BorderSide(color: c.outlineVariant)),
    enabledBorder: OutlineInputBorder(borderRadius: BorderRadius.circular(10), borderSide: BorderSide(color: c.outlineVariant)),
    focusedBorder: OutlineInputBorder(borderRadius: BorderRadius.circular(10), borderSide: BorderSide(color: c.primary, width: 1.6)),
  );
}

void showMessage(BuildContext context, String text, {bool error = false}) {
  final m = ScaffoldMessenger.maybeOf(context);
  if (m == null) return;
  m.hideCurrentSnackBar();
  m.showSnackBar(SnackBar(
    content: Text(text),
    backgroundColor: error ? Hd.dangerLight : null,
    duration: Duration(milliseconds: error ? 6000 : 3000),
  ));
}
