import 'package:flutter_test/flutter_test.dart';
import 'package:folio/epub/href_resolver.dart';
import 'package:folio/reader/webview_reader.dart';

void main() {
  test('a string element is kept, any other type is dropped', () {
    final ok = progressEventFromMessage({
      'type': 'progress',
      'chapterIndex': 1,
      'progress': 0.5,
      'page': 1,
      'pages': 2,
      'element': 'n1',
    });
    final wrong = progressEventFromMessage({
      'type': 'progress',
      'chapterIndex': 1,
      'progress': 0.5,
      'page': 1,
      'pages': 2,
      'element': const ['n1'],
    });
    expect(ok!.element, 'n1');
    expect(wrong!.element, isNull);
  });

  test('a non-numeric chapter index is rejected', () {
    expect(
      progressEventFromMessage({
        'type': 'progress',
        'chapterIndex': 'two',
        'progress': 0.5,
        'page': 1,
        'pages': 2,
      }),
      isNull,
    );
  });

  test('unsupported link schemes produce a visible message', () {
    expect(
      unsupportedLinkMessage('http://example.com'),
      'External links are not opened by Folio.',
    );
    expect(
      unsupportedLinkMessage('https://example.com'),
      'External links are not opened by Folio.',
    );
    expect(
      unsupportedLinkMessage('mailto:reader@example.com'),
      'mailto links are not opened by Folio.',
    );
    expect(
      unsupportedLinkMessage('tel:+15551234'),
      'tel links are not opened by Folio.',
    );
    expect(unsupportedLinkMessage('file:///book/ch2.xhtml'), isNull);
    expect(unsupportedLinkMessage('#note1'), isNull);
  });

  test('a link to a book resource names the real problem', () {
    expect(
      bookLinkErrorMessage('/cache/book/OEBPS/images/pic.jpg', '/cache/book'),
      'This link does not point to a readable page.',
    );
    expect(
      bookLinkErrorMessage('/elsewhere/notes.xhtml', '/cache/book'),
      'This link points outside the book.',
    );
  });

  test('the open timing lists every shell step and the chapter size', () {
    final details = openTimingDetails({
      'type': 'chapterReady',
      'chapterIndex': 3,
      'timing': {'received': 2, 'parsed': 40, 'frame2': 900},
      'htmlLength': 204800,
      'pages': 87,
    });

    expect(
      details,
      'js: received 2 ms, parsed 40 ms, frame2 900 ms; chapter 200 KiB, 87 pages',
    );
  });

  test('an old shell without timing still produces a log line', () {
    expect(
      openTimingDetails({'type': 'chapterReady', 'chapterIndex': 0}),
      'js: no timing; chapter ? KiB, ? pages',
    );
  });
}
