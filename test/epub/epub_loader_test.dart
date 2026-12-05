import 'dart:convert';
import 'dart:io';
import 'dart:isolate';

import 'package:archive/archive.dart';

import 'package:flutter_test/flutter_test.dart';
import 'package:folio/epub/epub.dart';
import 'package:folio/epub/epub_metadata.dart';
import 'package:path/path.dart' as p;

import '../support/epub_fixture.dart';

void main() {
  late Directory tmp;
  late Directory cache;

  setUp(() async {
    tmp = await Directory.systemTemp.createTemp('folio_epub_test_');
    cache = Directory(p.join(tmp.path, 'cache'));
  });

  tearDown(() async {
    if (await tmp.exists()) await tmp.delete(recursive: true);
  });

  EpubLoader loader() => EpubLoader(cacheRoot: cache);

  group('EPUB 2', () {
    test('parses metadata, spine order, TOC and cover', () async {
      final file = await EpubFixture.write(tmp, epub2Entries());
      final book = await loader().load(file.path);

      expect(book.title, 'Old Book');
      expect(book.author, 'Jane Doe');
      expect(book.chapters, hasLength(2));
      expect(book.chapters[0].href, 'text/ch1.xhtml');
      expect(book.chapters[1].href, 'text/ch2.xhtml');
      expect(book.chapters[0].title, 'One');
      expect(book.chapters[1].title, 'Two');
      expect(book.toc, hasLength(2));
      expect(book.toc[1].chapterIndex, 1);
      expect(book.toc[1].fragment, 'sec');
      expect(book.coverImagePath, endsWith('OEBPS/images/Cover.JPG'));
      expect(File(book.coverImagePath!).existsSync(), isTrue);
      expect(book.totalChapterBytes, greaterThan(0));
    });

    test('excludes non-linear pages from the reading flow', () async {
      final file = await EpubFixture.write(tmp, epub2Entries());
      final book = await loader().load(file.path);
      expect(book.chapters.map((c) => c.href), [
        'text/ch1.xhtml',
        'text/ch2.xhtml',
      ]);
      expect(book.auxiliaryDocuments.map((c) => c.href), [
        'text/notes.xhtml',
        'text/endnotes.xhtml',
      ]);
    });

    test(
      'keeps auxiliary documents openable and out of next/previous',
      () async {
        const ncx = '''
<?xml version="1.0" encoding="UTF-8"?>
<ncx xmlns="http://www.daisy.org/z3986/2005/ncx/" version="2005-1">
  <navMap>
    <navPoint id="n1"><navLabel><text>One</text></navLabel>
      <content src="text/ch1.xhtml"/></navPoint>
    <navPoint id="n2"><navLabel><text>Notes</text></navLabel>
      <content src="text/notes.xhtml#n1"/></navPoint>
    <navPoint id="n3"><navLabel><text>Endnotes</text></navLabel>
      <content src="text/endnotes.xhtml"/></navPoint>
  </navMap>
</ncx>
''';
        final file = await EpubFixture.write(tmp, epub2Entries(ncx: ncx));
        final book = await loader().load(file.path);

        expect(book.chapters, hasLength(2));
        expect(book.auxiliaryDocuments, hasLength(2));
        expect(book.documentCount, 4);
        expect(book.allDocuments, hasLength(4));
        expect(book.documentAt(2)?.relPath, 'OEBPS/text/notes.xhtml');
        expect(book.documentAt(3)?.relPath, 'OEBPS/text/endnotes.xhtml');
        expect(book.documentAt(4), isNull);

        expect(book.nextReadingIndex(0), 1);
        expect(book.nextReadingIndex(1), isNull);
        expect(book.nextReadingIndex(2), isNull);
        expect(book.previousReadingIndex(1), 0);
        expect(book.previousReadingIndex(2), isNull);
        expect(book.readingOrderPosition(1), 2);
        expect(book.readingOrderPosition(2), isNull);

        expect(
          book.toc
              .where((entry) => entry.chapterIndex == 2)
              .map((e) => e.title),
          contains('Notes'),
        );
      },
    );

    test('reads NCX nesting levels', () async {
      const ncx = '''
<?xml version="1.0" encoding="UTF-8"?>
<ncx xmlns="http://www.daisy.org/z3986/2005/ncx/" version="2005-1">
  <navMap>
    <navPoint id="p1"><navLabel><text>Part</text></navLabel>
      <content src="text/ch1.xhtml"/>
      <navPoint id="p2"><navLabel><text>Chapter</text></navLabel>
        <content src="text/ch1.xhtml#start"/>
        <navPoint id="p3"><navLabel><text>Section</text></navLabel>
          <content src="text/ch2.xhtml"/></navPoint>
      </navPoint>
    </navPoint>
  </navMap>
</ncx>
''';
      final file = await EpubFixture.write(tmp, epub2Entries(ncx: ncx));
      final book = await loader().load(file.path);

      expect(book.toc.map((entry) => entry.title), [
        'Part',
        'Chapter',
        'Section',
      ]);
      expect(book.toc.map((entry) => entry.level), [0, 1, 2]);
    });

    test('opens a book whose package and nav have invalid UTF-8', () async {
      final marked = epub3Opf.replaceFirst('New Book', 'New@@BYTE@@Book');
      final parts = marked.split('@@BYTE@@');
      final opfBytes = <int>[
        ...utf8.encode(parts[0]),
        0xff,
        ...utf8.encode(parts[1]),
      ];
      final navMarked = epub3Nav.replaceFirst('First', 'Fir@@BYTE@@st');
      final navParts = navMarked.split('@@BYTE@@');
      final navBytes = <int>[
        ...utf8.encode(navParts[0]),
        0xff,
        ...utf8.encode(navParts[1]),
      ];
      final entries = <String, Object>{...epub3Entries()};
      entries.remove('OEBPS/nav.xhtml');
      entries['OEBPS/content.opf'] = opfBytes;
      entries['OEBPS/nav.xhtml'] = navBytes;

      final file = await EpubFixture.write(tmp, entries);
      final book = await loader().load(file.path);

      expect(book.chapters, hasLength(2));
      expect(book.title, contains('New'));
      expect(book.toc, isNotEmpty);
    });

    test('falls back to the guide cover chapter image', () async {
      final opf = epub2Opf
          .replaceFirst('    <meta name="cover" content="cover-img"/>\n', '')
          .replaceFirst(
            '<item id="cover-img" href="images/Cover.JPG" media-type="image/jpeg"/>',
            '<item id="cover-page" href="text/cover.xhtml" '
                'media-type="application/xhtml+xml"/>',
          );
      final entries = epub2Entries(opf: opf)
        ..['OEBPS/text/cover.xhtml'] =
            '<html><body><svg><image xlink:href="../images/pic.jpg"/></svg>'
            '</body></html>';
      final file = await EpubFixture.write(tmp, entries);
      final book = await loader().load(file.path);
      expect(book.coverImagePath, endsWith('OEBPS/images/pic.jpg'));
    });

    test('skips a non-image cover metadata entry', () async {
      final opf = epub2Opf.replaceFirst(
        '<item id="cover-img" href="images/Cover.JPG" media-type="image/jpeg"/>',
        '<item id="cover-img" href="text/cover.xhtml" '
            'media-type="application/xhtml+xml"/>',
      );
      final entries = epub2Entries(opf: opf)
        ..['OEBPS/text/cover.xhtml'] =
            '<html><body><img src="../images/pic.jpg"/></body></html>';
      final file = await EpubFixture.write(tmp, entries);
      final book = await loader().load(file.path);
      expect(book.coverImagePath, endsWith('OEBPS/images/pic.jpg'));
    });

    test('joins all creators the same way as the library metadata', () async {
      final opf = epub2Opf.replaceFirst(
        '<dc:creator>Jane Doe</dc:creator>',
        '<dc:creator>Jane Doe</dc:creator><dc:creator>John Roe</dc:creator>',
      );
      final file = await EpubFixture.write(tmp, epub2Entries(opf: opf));
      final book = await loader().load(file.path);
      final metadata = await readEpubMetadata(file.path);
      expect(book.author, 'Jane Doe, John Roe');
      expect(book.author, metadata.author);
    });

    test('falls back to the first image in the first spine chapter', () async {
      final opf = epub2Opf
          .replaceFirst('    <meta name="cover" content="cover-img"/>\n', '')
          .replaceFirst('  <guide>\n', '  <guide></guide>\n  <!--\n')
          .replaceFirst('  </guide>\n', '  -->\n')
          .replaceFirst(
            '<item id="cover-img" href="images/Cover.JPG" media-type="image/jpeg"/>',
            '',
          );
      final file = await EpubFixture.write(tmp, epub2Entries(opf: opf));
      final book = await loader().load(file.path);
      expect(book.coverImagePath, endsWith('OEBPS/images/pic.jpg'));
    });

    test('treats an all non-linear spine as the reading order', () async {
      final opf = epub2Opf
          .replaceFirst(
            '<itemref idref="ch1"/>',
            '<itemref idref="ch1" linear="no"/>',
          )
          .replaceFirst(
            '<itemref idref="ch2"/>',
            '<itemref idref="ch2" linear="no"/>',
          );
      final file = await EpubFixture.write(tmp, epub2Entries(opf: opf));

      final book = await loader().load(file.path);

      expect(book.chapters.map((c) => c.href), [
        'text/ch1.xhtml',
        'text/ch2.xhtml',
        'text/notes.xhtml',
      ]);
    });
  });

  group('EPUB 3', () {
    test('reads cover-image, nav TOC and creators', () async {
      final file = await EpubFixture.write(tmp, epub3Entries());
      final book = await loader().load(file.path);

      expect(book.title, 'New Book');
      expect(book.author, 'John Roe');
      expect(book.coverImagePath, endsWith('OEBPS/images/cover.png'));
      expect(book.chapters, hasLength(2));
      expect(book.toc.map((t) => t.title), ['First', 'Second']);
      expect(book.toc[1].chapterIndex, 1);
      expect(book.toc[1].fragment, 'sec');
    });

    test('ignores a non-image cover-image property', () async {
      final opf = epub3Opf.replaceFirst(
        'href="images/cover.png" media-type="image/png"',
        'href="text/ch1.xhtml" media-type="application/xhtml+xml"',
      );
      final file = await EpubFixture.write(tmp, epub3Entries(opf: opf));
      final book = await loader().load(file.path);
      expect(book.coverImagePath, endsWith('OEBPS/images/pic.jpg'));
    });

    test(
      'includes the navigation document even when it is not linear',
      () async {
        final opf = epub3Opf.replaceFirst(
          '<itemref idref="ch1"/>',
          '<itemref idref="nav" linear="no"/>\n    <itemref idref="ch1"/>',
        );
        final file = await EpubFixture.write(tmp, epub3Entries(opf: opf));
        final book = await loader().load(file.path);

        expect(book.chapters.map((c) => c.href), [
          'nav.xhtml',
          'text/ch1.xhtml',
          'text/ch2.xhtml',
        ]);
        expect(book.toc[0].chapterIndex, 1);
        expect(book.toc[1].chapterIndex, 2);
      },
    );

    test('keeps TOC nesting from the nav document', () async {
      const nav = '''
<html xmlns="http://www.w3.org/1999/xhtml"
      xmlns:epub="http://www.idpf.org/2007/ops">
<body>
  <nav epub:type="toc"><ol>
    <li><a href="text/ch1.xhtml">Part one</a>
      <ol><li><a href="text/ch2.xhtml#sec">Section</a></li></ol>
    </li>
  </ol></nav>
</body>
</html>
''';
      final entries = epub3Entries()..['OEBPS/nav.xhtml'] = nav;
      final file = await EpubFixture.write(tmp, entries);
      final book = await loader().load(file.path);

      expect(book.toc.map((t) => t.title), ['Part one', 'Section']);
      expect(book.toc.map((t) => t.level), [0, 1]);
    });

    test(
      'manifest properties separated by tabs still find the cover and nav',
      () async {
        final opf = epub3Opf.replaceFirst(
          'properties="nav"',
          'properties="nav\tcover-image"',
        );
        final file = await EpubFixture.write(tmp, epub3Entries(opf: opf));
        final loader = EpubLoader(
          cacheRoot: Directory(p.join(tmp.path, 'cache')),
        );
        final document = await loader.load(file.path);
        expect(document.coverImagePath, isNotNull);
        expect(document.toc, isNotEmpty);
      },
    );

    test('supports URL-encoded manifest hrefs', () async {
      final opf = epub3Opf.replaceFirst(
        '<item id="cover" href="images/cover.png" media-type="image/png"',
        '<item id="cover" href="images/My%20Cover.png" media-type="image/png"',
      );
      final entries = epub3Entries(opf: opf)
        ..remove('OEBPS/images/cover.png')
        ..['OEBPS/images/My Cover.png'] = 'cover-bytes';
      final file = await EpubFixture.write(tmp, entries);
      final book = await loader().load(file.path);
      expect(book.coverImagePath, endsWith('OEBPS/images/My Cover.png'));
    });

    test(
      'an all non-linear spine with a nav still opens every chapter',
      () async {
        final opf = epub3Opf.replaceFirst(
          '  <spine>\n'
              '    <itemref idref="ch1"/>\n'
              '    <itemref idref="ch2"/>\n'
              '  </spine>',
          '  <spine>\n'
              '    <itemref idref="nav" linear="no"/>\n'
              '    <itemref idref="ch1" linear="no"/>\n'
              '    <itemref idref="ch2" linear="no"/>\n'
              '  </spine>',
        );
        final file = await EpubFixture.write(tmp, epub3Entries(opf: opf));

        final book = await loader().load(file.path);

        expect(book.chapters.map((c) => c.href), [
          'nav.xhtml',
          'text/ch1.xhtml',
          'text/ch2.xhtml',
        ]);
        expect(book.auxiliaryDocuments, isEmpty);
      },
    );
  });

  group('cache', () {
    test('extracts once and reuses the cache for an unchanged file', () async {
      final file = await EpubFixture.write(tmp, epub2Entries());
      final l = loader();
      final first = await l.load(file.path);
      final sentinel = File(p.join(first.cacheDir, 'sentinel.txt'));
      await sentinel.writeAsString('keep me');

      final second = await l.load(file.path);
      expect(second.cacheDir, first.cacheDir);
      expect(sentinel.existsSync(), isTrue);
    });

    test(
      'reuses the cache when the container is stored in lower case',
      () async {
        final entries = epub2Entries();
        entries['meta-inf/container.xml'] = entries.remove(
          'META-INF/container.xml',
        )!;
        final file = await EpubFixture.write(tmp, entries);
        final l = loader();
        final first = await l.load(file.path);
        final sentinel = File(p.join(first.cacheDir, 'sentinel.txt'));
        await sentinel.writeAsString('keep me');

        final second = await l.load(file.path);
        expect(second.title, first.title);
        expect(
          sentinel.existsSync(),
          isTrue,
          reason: 'an unchanged book must not be extracted again',
        );
      },
    );

    test('re-extracts when size or mtime changes', () async {
      final file = await EpubFixture.write(tmp, epub2Entries());
      final l = loader();
      final first = await l.load(file.path);
      final sentinel = File(p.join(first.cacheDir, 'sentinel.txt'));
      await sentinel.writeAsString('stale');

      // Rewrite the book with one extra file and a new modification time.
      await EpubFixture.write(
        tmp,
        epub2Entries()
          ..['OEBPS/extra.txt'] = 'extra'
          ..['META-INF/container.xml'] = containerXml,
      );
      final second = await l.load(file.path);
      expect(second.cacheDir, first.cacheDir);
      expect(sentinel.existsSync(), isFalse);
      expect(
        File(p.join(second.cacheDir, 'OEBPS/extra.txt')).existsSync(),
        isTrue,
      );
    });
  });

  test('a chapter title prefers its heading over the book title', () async {
    final entries = epub2Entries()..remove('OEBPS/toc.ncx');
    final file = await EpubFixture.write(tmp, {
      ...entries,
      'OEBPS/text/ch1.xhtml':
          '<html><head><title>Old Book</title></head>'
          '<body><h1>Chapter One</h1><p>x</p></body></html>',
    });
    final document = await loader().load(file.path);
    // Without an NCX entry the chapter falls back to its own markup; the
    // document title repeats the book title, so the heading must win.
    expect(document.chapters.first.title, 'Chapter One');
  });

  group('robustness', () {
    test('rejects a damaged archive with a clear EpubException', () async {
      final file = File(p.join(tmp.path, 'broken.epub'));
      await file.writeAsBytes([1, 2, 3, 4, 5]);
      expect(() => loader().load(file.path), throwsA(isA<EpubException>()));
    });

    test('rejects a book with too many files and cleans up', () async {
      final entries = <String, Object>{
        'META-INF/container.xml': containerXml,
        'OEBPS/content.opf': epub2Opf,
      };
      for (var index = 0; index < 20001; index++) {
        entries['OEBPS/junk/$index.txt'] = '';
      }
      final file = await EpubFixture.write(tmp, entries);

      await expectLater(
        loader().load(file.path),
        throwsA(
          isA<EpubException>().having(
            (e) => e.message,
            'message',
            contains('too many files'),
          ),
        ),
      );
      expect(await cache.exists(), isTrue);
      expect(await cache.list().toList(), isEmpty);
    });

    test('rejects a book without META-INF/container.xml', () async {
      final file = await EpubFixture.write(tmp, {
        'OEBPS/content.opf': epub2Opf,
      });
      expect(
        () => loader().load(file.path),
        throwsA(
          isA<EpubException>().having(
            (e) => e.message,
            'message',
            contains('container.xml'),
          ),
        ),
      );
    });

    test('never writes outside the extraction folder (zip slip)', () async {
      final file = await EpubFixture.write(
        tmp,
        epub2Entries()
          ..['../evil.txt'] = 'evil'
          ..['/absolute.txt'] = 'evil',
      );
      final book = await loader().load(file.path);
      expect(File(p.join(tmp.path, 'evil.txt')).existsSync(), isFalse);
      expect(File('/absolute.txt').existsSync(), isFalse);
      expect(
        File(p.join(book.cacheDir, '..', 'evil.txt')).existsSync(),
        isFalse,
      );
    });
  });

  test(
    're-extraction keeps the previous folder until the new one is ready',
    () async {
      final file = await EpubFixture.write(tmp, epub2Entries());
      await loader().load(file.path);

      Directory? previousSeen;
      final replacing = EpubLoader(
        cacheRoot: cache,
        beforeReplace: (previous, fresh) async {
          previousSeen = previous;
          expect(await previous.exists(), isTrue);
          expect(
            await File(
              p.join(previous.path, 'META-INF', 'container.xml'),
            ).exists(),
            isTrue,
          );
        },
      );

      await Future<void>.delayed(const Duration(milliseconds: 20));
      await file.setLastModified(
        DateTime.now().add(const Duration(seconds: 2)),
      );
      await replacing.load(file.path);

      expect(previousSeen, isNotNull);
      expect(
        cache.listSync().whereType<Directory>().where(
          (dir) => dir.path.contains('.old-'),
        ),
        isEmpty,
        reason: 'the replaced folder is deleted after the rename',
      );
    },
  );

  test('clearCache keeps the book that is currently open', () async {
    final first = await EpubFixture.write(tmp, epub2Entries(), name: 'a.epub');
    final second = await EpubFixture.write(tmp, epub3Entries(), name: 'b.epub');
    final loaderUnderTest = loader();
    final firstBook = await loaderUnderTest.load(first.path);
    final secondBook = await loaderUnderTest.load(second.path);

    await loaderUnderTest.clearCache(keepBookPaths: {firstBook.filePath});

    expect(Directory(firstBook.cacheDir).existsSync(), isTrue);
    expect(Directory(secondBook.cacheDir).existsSync(), isFalse);
  });

  test(
    'clearCache keeps the open book even with an unnormalized path',
    () async {
      final first = await EpubFixture.write(
        tmp,
        epub2Entries(),
        name: 'a.epub',
      );
      final second = await EpubFixture.write(
        tmp,
        epub3Entries(),
        name: 'b.epub',
      );
      final loaderUnderTest = loader();
      final firstBook = await loaderUnderTest.load(first.path);
      final secondBook = await loaderUnderTest.load(second.path);
      // The marker stores a normalized absolute path, so a `..` segment in the
      // caller's path must not defeat the comparison.
      final keep = p.join(tmp.path, 'unused', '..', p.basename(first.path));

      await loaderUnderTest.clearCache(keepBookPaths: {keep});

      expect(Directory(firstBook.cacheDir).existsSync(), isTrue);
      expect(Directory(secondBook.cacheDir).existsSync(), isFalse);
    },
  );

  test('reads a chapter heading that appears late in the document', () async {
    final padding = List.filled(600, '<p>Front matter text.</p>').join();
    final chapter =
        '''
<html xmlns="http://www.w3.org/1999/xhtml">
<head><title>Two</title></head>
<body>$padding<h3>Late Heading</h3><p>Second chapter.</p></body></html>
''';
    final entries = epub2Entries(
      ncx: epub2Ncx.replaceFirst('<text>Two</text>', '<text></text>'),
    )..['OEBPS/text/ch2.xhtml'] = chapter;
    final file = await EpubFixture.write(tmp, entries);

    final book = await loader().load(file.path);
    final second = book.chapters.firstWhere((c) => c.index == 1);

    expect(second.title, 'Late Heading');
  });

  test(
    'opening a new book extracts and parses through the isolate runner',
    () async {
      final runs = <String>[];
      final file = await EpubFixture.write(tmp, epub2Entries());

      final book = await EpubLoader(
        cacheRoot: cache,
        isolateRunner: <T>(Future<T> Function() computation) {
          runs.add('run');
          return Isolate.run(computation);
        },
      ).load(file.path);

      expect(book.title, 'Old Book');
      expect(runs, hasLength(2), reason: 'extraction and parsing');
    },
  );

  test('chapter preparation runs through the isolate runner', () async {
    final runs = <String>[];
    final file = await EpubFixture.write(tmp, epub2Entries());
    final book = await EpubLoader(
      cacheRoot: cache,
      isolateRunner: <T>(Future<T> Function() computation) {
        runs.add('run');
        return Isolate.run(computation);
      },
    ).load(file.path);
    runs.clear();

    final content = await book.loadChapterContent(book.chapters.first);

    expect(
      runs,
      hasLength(1),
      reason: 'rewriting and CSS scoping are isolated',
    );
    expect(content.bodyHtml, contains('file://'));
    expect(content.bodyHtml, contains('pic.jpg'));
  });

  test(
    'reopening a cached book only parses through the isolate runner',
    () async {
      final file = await EpubFixture.write(tmp, epub2Entries());
      await loader().load(file.path);

      final runs = <String>[];
      await EpubLoader(
        cacheRoot: cache,
        isolateRunner: <T>(Future<T> Function() computation) {
          runs.add('run');
          return Isolate.run(computation);
        },
      ).load(file.path);

      expect(runs, hasLength(1), reason: 'no extraction, parse only');
    },
  );

  test('streams a large entry out byte for byte', () async {
    final payload = List<int>.generate(4 * 1024 * 1024, (index) => index % 251);
    final file = await EpubFixture.write(tmp, {
      ...epub2Entries(),
      'OEBPS/images/large.bin': payload,
    });

    final book = await loader().load(file.path);
    final extracted = File(
      p.join(book.rootDir, 'OEBPS', 'images', 'large.bin'),
    );

    expect(await extracted.length(), payload.length);
    final actual = await extracted.readAsBytes();
    expect(
      actual,
      payload,
      reason: 'every byte of the streamed entry must match',
    );
  });
  test('prefers a role="doc-toc" nav and ignores landmarks', () async {
    const nav = '''
<html xmlns="http://www.w3.org/1999/xhtml"
      xmlns:epub="http://www.idpf.org/2007/ops">
<body>
  <nav epub:type="landmarks"><ol>
    <li><a href="text/ch1.xhtml">Cover</a></li>
  </ol></nav>
  <nav epub:type="page-list"><ol>
    <li><a href="text/ch2.xhtml">Page 1</a></li>
  </ol></nav>
  <nav role="doc-toc"><ol>
    <li><a href="text/ch1.xhtml">First</a></li>
    <li><a href="text/ch2.xhtml#sec">Second</a></li>
  </ol></nav>
</body>
</html>
''';
    final entries = epub3Entries()..['OEBPS/nav.xhtml'] = nav;
    final file = await EpubFixture.write(tmp, entries);
    final book = await loader().load(file.path);

    expect(book.toc.map((t) => t.title), ['First', 'Second']);
  });

  test('skips non-HTML spine items instead of decoding them as text', () async {
    final opf = epub2Opf
        .replaceFirst(
          '<item id="css" href="style/book.css" media-type="text/css"/>',
          '<item id="page" href="images/pic.jpg" media-type="image/jpeg"/>\n'
              '    <item id="css" href="style/book.css" media-type="text/css"/>',
        )
        .replaceFirst(
          '<itemref idref="ch2"/>',
          '<itemref idref="ch2"/>\n    <itemref idref="page"/>',
        );
    final file = await EpubFixture.write(tmp, epub2Entries(opf: opf));
    final book = await loader().load(file.path);

    expect(book.chapters.map((c) => c.relPath), [
      'OEBPS/text/ch1.xhtml',
      'OEBPS/text/ch2.xhtml',
    ]);
  });

  test('bounds extraction by the bytes actually written', () async {
    final archive = Archive();
    for (final entry in epub2Entries().entries) {
      archive.addFile(ArchiveFile.string(entry.key, entry.value));
    }
    // The directory entry lies about its size. Either the archive decoder's
    // own limit or the bounded output stream must stop it before the whole
    // bomb reaches the cache, and both surface as the loader's own error.
    archive.addFile(
      ArchiveFile('OEBPS/bomb.bin', 4, List<int>.filled(64 * 1024, 7)),
    );
    final file = File(p.join(tmp.path, 'bomb.epub'));
    await file.writeAsBytes(ZipEncoder().encode(archive));

    final limited = EpubLoader(cacheRoot: cache, maxExtractBytes: 32 * 1024);
    expect(() => limited.load(file.path), throwsA(isA<EpubException>()));
  });
}
