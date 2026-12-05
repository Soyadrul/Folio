import 'dart:async';
import 'dart:io';

import 'package:flutter/widgets.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:folio/models/app_settings.dart';
import 'package:google_fonts/google_fonts.dart';
import 'package:path/path.dart' as p;

/// Runs once around every test file in this directory.
///
/// `google_fonts` loads the bundled TTFs with real file IO. Since Flutter 3.50
/// the engine's `fontsChange` message makes every text render object schedule
/// a frame callback. When the first widget test of a file triggered the load,
/// that callback arrived after the test body had finished, and the test failed
/// with "An animation is still running even after the widget tree was
/// disposed". Loading every bundled font before any test starts means no
/// widget test ever waits for one.
Future<void> testExecutable(FutureOr<void> Function() testMain) async {
  TestWidgetsFlutterBinding.ensureInitialized();
  // The app disables runtime fetching in `main.dart`; tests must not reach the
  // network either, and a missing asset should fail instead of downloading.
  GoogleFonts.config.allowRuntimeFetching = false;
  await _preloadBundledFonts();
  await testMain();
}

Future<void> _preloadBundledFonts() async {
  final families = {
    for (final family in kAvailableFonts) family.replaceAll(' ', ''): family,
  };
  final files = Directory('assets/google_fonts')
      .listSync()
      .whereType<File>()
      .where((file) => file.path.endsWith('.ttf'));
  for (final file in files) {
    // `google_fonts` names its assets `<FamilyWithoutSpaces>-<Variant>.ttf`.
    final name = p.basenameWithoutExtension(file.path);
    final dash = name.lastIndexOf('-');
    final family = dash < 0 ? null : families[name.substring(0, dash)];
    final variant = dash < 0 ? null : _variants[name.substring(dash + 1)];
    if (family == null || variant == null) {
      throw StateError(
        'Cannot preload ${file.path}: add its family to kAvailableFonts or '
        'its variant to _variants in test/flutter_test_config.dart.',
      );
    }
    GoogleFonts.getFont(
      family,
      fontWeight: variant.weight,
      fontStyle: variant.style,
    );
  }
  await GoogleFonts.pendingFonts();
}

const _variants = {
  'Regular': (weight: FontWeight.w400, style: FontStyle.normal),
  'Italic': (weight: FontWeight.w400, style: FontStyle.italic),
  'SemiBold': (weight: FontWeight.w600, style: FontStyle.normal),
  'Bold': (weight: FontWeight.w700, style: FontStyle.normal),
};
