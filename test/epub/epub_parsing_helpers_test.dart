import 'dart:convert';

import 'package:flutter_test/flutter_test.dart';
import 'package:folio/epub/epub.dart';

void main() {
  group('epubManifestProperties', () {
    test('splits on any whitespace and lowercases', () {
      expect(epubManifestProperties('  nav\tcover-image\nscripted  '), {
        'nav',
        'cover-image',
        'scripted',
      });
    });

    test('an empty value has no properties', () {
      expect(epubManifestProperties(''), isEmpty);
    });
  });

  group('decodeEpubText', () {
    test('decodes UTF-8 with a BOM', () {
      final bytes = [0xEF, 0xBB, 0xBF, ...utf8.encode('héllo')];
      expect(decodeEpubText(bytes), 'héllo');
    });

    test('decodes UTF-16 little endian with a BOM', () {
      final bytes = [0xFF, 0xFE];
      for (final unit in 'héllo'.codeUnits) {
        bytes.addAll([unit & 0xFF, unit >> 8]);
      }
      expect(decodeEpubText(bytes), 'héllo');
    });

    test('decodes UTF-16 big endian with a BOM', () {
      final bytes = [0xFE, 0xFF];
      for (final unit in 'héllo'.codeUnits) {
        bytes.addAll([unit >> 8, unit & 0xFF]);
      }
      expect(decodeEpubText(bytes), 'héllo');
    });

    test('falls back to malformed UTF-8 instead of throwing', () {
      expect(decodeEpubText([0x41, 0xFF, 0x42]), contains('A'));
    });

    test('honours an ISO-8859-1 XML declaration', () {
      final bytes = latin1.encode(
        '<?xml version="1.0" encoding="ISO-8859-1"?><t>città</t>',
      );
      expect(decodeEpubText(bytes), contains('città'));
    });

    test('decodes Windows-1252 punctuation from a meta charset', () {
      final bytes = <int>[
        ...ascii.encode(
          '<html><head><meta http-equiv="Content-Type" '
          'content="text/html; charset=windows-1252"/></head><body>',
        ),
        0x93, ...ascii.encode('caf'), 0xE9, 0x94, 0x96, // “café”–
        ...ascii.encode('</body></html>'),
      ];
      expect(decodeEpubText(bytes), contains('\u201Ccafé\u201D\u2013'));
    });

    test('a legacy label on real UTF-8 still decodes as UTF-8', () {
      final bytes = utf8.encode(
        '<?xml version="1.0" encoding="iso-8859-1"?><t>città</t>',
      );
      expect(decodeEpubText(bytes), contains('città'));
    });

    test('a stylesheet @charset is honoured', () {
      final bytes = latin1.encode(
        '@charset "iso-8859-1"; p::after{content:"é"}',
      );
      expect(decodeEpubText(bytes), contains('"é"'));
    });

    test('an unknown declared encoding keeps the UTF-8 fallback', () {
      final bytes = [
        ...ascii.encode('<?xml version="1.0" encoding="koi8-r"?><t>'),
        0xFF,
        ...ascii.encode('</t>'),
      ];
      expect(decodeEpubText(bytes), contains('\uFFFD'));
    });
  });

  group('chapterTitleFromHtml', () {
    test('prefers the first heading over the document title', () {
      expect(
        chapterTitleFromHtml(
          '<html><head><title>Old Book</title></head>'
          '<body><h1>Chapter One</h1></body></html>',
          bookTitle: 'Old Book',
        ),
        'Chapter One',
      );
    });

    test('uses the title when it is not the book title', () {
      expect(
        chapterTitleFromHtml(
          '<html><head><title>Prologue</title></head><body></body></html>',
          bookTitle: 'Old Book',
        ),
        'Prologue',
      );
    });

    test('returns nothing when the title is the book title', () {
      expect(
        chapterTitleFromHtml('<title>Old Book</title>', bookTitle: 'Old Book'),
        '',
      );
    });

    test('returns the title when there is no book title', () {
      expect(chapterTitleFromHtml('<title>Prologue</title>'), 'Prologue');
    });

    test('does not treat <titlepage> as a title element', () {
      expect(
        chapterTitleFromHtml(
          '<html><head><titlepage>no</titlepage></head>'
          '<body></body></html>',
          bookTitle: 'Old Book',
        ),
        '',
      );
    });

    test('still reads a real title in the same shape', () {
      expect(
        chapterTitleFromHtml(
          '<html><head><title>Prologue</title></head>'
          '<body></body></html>',
          bookTitle: 'Old Book',
        ),
        'Prologue',
      );
    });

    test('falls through an empty heading to the title', () {
      expect(
        chapterTitleFromHtml(
          '<html><head><title>Prologue</title></head>'
          '<body><h1><img src="x"></h1></body></html>',
          bookTitle: 'Old Book',
        ),
        'Prologue',
      );
    });

    test('strips markup and decodes entities in a heading', () {
      expect(
        chapterTitleFromHtml('<h1>Chapter &amp; <em>One</em></h1>'),
        'Chapter & One',
      );
    });

    test('accepts h3 and h4 headings', () {
      expect(
        chapterTitleFromHtml('<body><h3>Chapter Three</h3></body>'),
        'Chapter Three',
      );
      expect(
        chapterTitleFromHtml('<body><h4>Chapter Four</h4></body>'),
        'Chapter Four',
      );
    });

    test('ignores headings below h4', () {
      expect(chapterTitleFromHtml('<body><h5>Too deep</h5></body>'), '');
    });
  });

  group('isEpubImagePath', () {
    test('recognises common and newer image extensions', () {
      for (final path in [
        'a/b.JPG',
        'a/b.jpeg',
        'a/b.jfif',
        'a/b.avif',
        'a/b.svg',
        'a/b.webp',
      ]) {
        expect(isEpubImagePath(path), isTrue, reason: path);
      }
    });

    test('rejects non-images', () {
      expect(isEpubImagePath('a/b.xhtml'), isFalse);
      expect(isEpubImagePath('a/b.css'), isFalse);
    });
  });
}
