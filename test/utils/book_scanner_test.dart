import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:folio/utils/book_scanner.dart';
import 'package:path/path.dart' as p;

import '../support/epub_fixture.dart';

void main() {
  late Directory tmp;

  setUp(() async {
    tmp = await Directory.systemTemp.createTemp('folio_scanner_test_');
  });

  tearDown(() async {
    if (await tmp.exists()) await tmp.delete(recursive: true);
  });

  Future<File> writeBook(
    String relativePath,
    Map<String, String> entries,
  ) async {
    final dir = Directory(p.join(tmp.path, p.dirname(relativePath)));
    await dir.create(recursive: true);
    return EpubFixture.write(dir, entries, name: p.basename(relativePath));
  }

  test('finds nested EPUBs and sorts them by title', () async {
    await writeBook('shelf/b.epub', epub2Entries());
    await writeBook('shelf/deeper/a.epub', epub3Entries());
    await File(p.join(tmp.path, 'notes.txt')).writeAsString('not a book');

    final scan = await scanFolderForBooks(tmp.path);
    final books = scan.books;

    expect(books.map((b) => b.title), ['New Book', 'Old Book']);
    expect(books.map((b) => p.basename(b.path)), ['a.epub', 'b.epub']);
    expect(books.every((b) => b.author.isNotEmpty), isTrue);
    expect(books.every((b) => b.lastModifiedMs > 0), isTrue);
  });

  test('sorts accented titles next to their unaccented letters', () async {
    Future<void> writeTitle(String name, String title) => writeBook(
      '$name.epub',
      epub2Entries(
        opf: epub2Opf.replaceFirst(
          '<dc:title>Old Book</dc:title>',
          '<dc:title>$title</dc:title>',
        ),
      ),
    );
    await writeTitle('z', 'Zeta');
    await writeTitle('e', 'Èdipo');
    await writeTitle('a', 'Alfa');

    final books = (await scanFolderForBooks(tmp.path)).books;

    expect(books.map((b) => b.title), ['Alfa', 'Èdipo', 'Zeta']);
  });

  test('keeps books with broken metadata using filename fallbacks', () async {
    await writeBook('good.epub', epub2Entries());
    final broken = File(p.join(tmp.path, 'broken.epub'));
    await broken.writeAsBytes([1, 2, 3, 4]);

    final books = (await scanFolderForBooks(tmp.path)).books;

    expect(books, hasLength(2));
    final brokenBook = books.firstWhere((b) => b.title == 'broken');
    expect(brokenBook.author, 'Unknown Author');
    expect(books.any((b) => b.title == 'Old Book'), isTrue);
  });

  test('returns a missing-folder result instead of scanning', () async {
    final scan = await scanFolderForBooks(p.join(tmp.path, 'does-not-exist'));

    expect(scan.exists, isFalse);
    expect(scan.books, isEmpty);
  });

  test('ignores files that are not .epub, case-insensitively', () async {
    await writeBook('UPPER.EPUB', epub2Entries());

    final books = (await scanFolderForBooks(tmp.path)).books;

    expect(books, hasLength(1));
    expect(books.single.title, 'Old Book');
  });

  test(
    'reuses cached metadata while the file signature is unchanged',
    () async {
      final file = await writeBook('cached.epub', epub2Entries());
      final cachePath = p.join(tmp.path, 'cache', 'metadata.json');

      final first = await scanFolderForBooks(tmp.path, cachePath: cachePath);
      expect(first.cacheHits, 0);
      expect(first.books.single.title, 'Old Book');
      expect(File(cachePath).existsSync(), isTrue);

      // Keep the size and modification time but destroy the contents. A scan
      // that re-read the archive would fall back to the file name.
      final bytes = await file.readAsBytes();
      final modified = await file.lastModified();
      await file.writeAsBytes(List<int>.filled(bytes.length, 0));
      await file.setLastModified(modified);

      final second = await scanFolderForBooks(tmp.path, cachePath: cachePath);
      expect(second.cacheHits, 1);
      expect(second.books.single.title, 'Old Book');

      // A changed modification time forces a re-read.
      await file.setLastModified(modified.add(const Duration(seconds: 2)));
      final third = await scanFolderForBooks(tmp.path, cachePath: cachePath);
      expect(third.cacheHits, 0);
      expect(third.books.single.title, 'cached');
    },
  );

  test('skips an unreadable sub-folder and reports it', () async {
    await writeBook('good.epub', epub2Entries());
    final locked = Directory(p.join(tmp.path, 'locked'));
    await locked.create();
    await writeBook('locked/hidden.epub', epub2Entries());
    await Process.run('chmod', ['000', locked.path]);
    addTearDown(() => Process.run('chmod', ['700', locked.path]));

    // Root ignores directory permissions; do not assert something the
    // environment cannot produce.
    var unreadable = false;
    try {
      await locked.list().toList();
    } on FileSystemException {
      unreadable = true;
    }
    if (!unreadable) return;

    final scan = await scanFolderForBooks(tmp.path);

    expect(scan.books.map((b) => b.title), contains('Old Book'));
    expect(scan.skippedFolders, greaterThan(0));
    expect(scan.unreadablePaths.any((path) => path.contains('locked')), isTrue);
  });

  test('switching library folders reuses the cache of both folders', () async {
    final firstDir = Directory(p.join(tmp.path, 'first'))..createSync();
    final secondDir = Directory(p.join(tmp.path, 'second'))..createSync();
    await writeBook('first/a.epub', epub2Entries());
    await writeBook('second/b.epub', epub3Entries());
    final cachePath = p.join(tmp.path, 'cache', 'metadata.json');

    final first = await scanFolderForBooks(firstDir.path, cachePath: cachePath);
    expect(first.cacheHits, 0);

    final second = await scanFolderForBooks(
      secondDir.path,
      cachePath: cachePath,
    );
    expect(second.cacheHits, 0);
    expect(second.books.single.title, 'New Book');

    final again = await scanFolderForBooks(firstDir.path, cachePath: cachePath);
    expect(again.books.single.title, 'Old Book');
    expect(again.cacheHits, 1);
  });
  test('reports a failed metadata scan and still lists the books', () async {
    await writeBook('shelf/a.epub', epub2Entries());

    final scan = await scanFolderForBooks(
      tmp.path,
      metadataLoader: () async => throw StateError('isolate failed'),
    );

    expect(scan.metadataFailed, isTrue);
    expect(scan.books, hasLength(1));
    expect(scan.books.single.title, 'a');
    expect(scan.books.single.author, 'Unknown Author');
    expect(scan.books.single.lastModifiedMs, greaterThan(0));
  });

  test('follows symlinked books and folders without looping', () async {
    final real = Directory(p.join(tmp.path, 'real'))..createSync();
    await EpubFixture.write(real, epub2Entries(), name: 'linked.epub');

    final shelf = Directory(p.join(tmp.path, 'shelf'))..createSync();
    Link(
      p.join(shelf.path, 'book.epub'),
    ).createSync(p.join(real.path, 'linked.epub'));

    final root = Directory(p.join(tmp.path, 'root'))..createSync();
    Link(p.join(root.path, 'shelf-link')).createSync(shelf.path);
    Link(p.join(shelf.path, 'loop')).createSync(root.path);

    final scan = await scanFolderForBooks(root.path);

    expect(scan.books, hasLength(1));
    expect(scan.books.single.title, 'Old Book');
  });

  test('keeps the library root spelling when the root is a symlink', () async {
    final real = Directory(p.join(tmp.path, 'real'))..createSync();
    await EpubFixture.write(real, epub2Entries(), name: 'a.epub');
    final link = Link(p.join(tmp.path, 'library'))..createSync(real.path);
    // The same book reachable directly and through a file link must appear
    // once, under the spelling of the library root the user picked.
    Link(
      p.join(link.path, 'linked.epub'),
    ).createSync(p.join(real.path, 'a.epub'));

    final scan = await scanFolderForBooks(link.path);

    expect(scan.books, hasLength(1));
    expect(scan.books.single.path, p.join(link.path, 'a.epub'));
  });

  test(
    'a folder link under a symlinked root keeps the root spelling',
    () async {
      final realRoot = Directory(p.join(tmp.path, 'real_root'))..createSync();
      final real = Directory(p.join(realRoot.path, 'real'))..createSync();
      await EpubFixture.write(real, epub2Entries(), name: 'book.epub');
      Link(p.join(realRoot.path, 'link')).createSync(real.path);
      final spelled = Link(p.join(tmp.path, 'spelled_root'))
        ..createSync(realRoot.path);

      final scan = await scanFolderForBooks(spelled.path);

      expect(scan.books.map((book) => book.path), [
        p.join(spelled.path, 'real', 'book.epub'),
      ]);
    },
  );

  test(
    'a folder reached only through a link keeps the root spelling',
    () async {
      // Which spelling the previous test sees first depends on the order the
      // file system lists `real` and `link`. Here the folder can be entered but
      // not listed directly, so the link is the only way in and the result no
      // longer depends on that order.
      final realRoot = Directory(p.join(tmp.path, 'real_root'))..createSync();
      final locked = Directory(p.join(realRoot.path, 'locked'))..createSync();
      final real = Directory(p.join(locked.path, 'real'))..createSync();
      await EpubFixture.write(real, epub2Entries(), name: 'book.epub');
      Link(p.join(realRoot.path, 'link')).createSync(real.path);
      final spelled = Link(p.join(tmp.path, 'spelled_root'))
        ..createSync(realRoot.path);
      Process.runSync('chmod', ['111', locked.path]);
      addTearDown(() => Process.runSync('chmod', ['755', locked.path]));
      var listable = true;
      try {
        locked.listSync();
      } on FileSystemException {
        listable = false;
      }
      if (listable) {
        markTestSkipped('file permissions are not enforced');
        return;
      }

      final scan = await scanFolderForBooks(spelled.path);

      expect(scan.books.map((book) => book.path), [
        p.join(spelled.path, 'locked', 'real', 'book.epub'),
      ]);
    },
  );
}
