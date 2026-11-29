import 'package:flutter_test/flutter_test.dart';
import 'package:folio/reader/webview_reader.dart';

void main() {
  test('renderer loss re-injects the live family after a font change', () {
    final fonts = ReaderFontFacesState()..shellBuilt('Merriweather');
    fonts.markInjected('Lora');

    expect(fonts.needsInjection('Lora'), isFalse);
    fonts.rendererLost();
    expect(fonts.needsInjection('Lora'), isTrue);
  });

  test('a shell built with the current family needs no extra injection', () {
    final fonts = ReaderFontFacesState()..shellBuilt('Lora');

    expect(fonts.needsInjection('Lora'), isFalse);
  });
}
