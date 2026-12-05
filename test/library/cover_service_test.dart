import 'dart:convert';
import 'dart:io';
import 'dart:typed_data';

import 'package:crypto/crypto.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:folio/library/cover_service.dart';
import 'package:folio/models/book.dart';
import 'package:image/image.dart' as img;
import 'package:path/path.dart' as p;

import '../support/epub_fixture.dart';

List<int> coverBytes({int width = 600, int height = 900, int shade = 120}) {
  final image = img.Image(width: width, height: height);
  img.fill(image, color: img.ColorRgb8(shade, 80, 40));
  return img.encodeJpg(image, quality: 88);
}

/// A valid 24-bit BMP header claiming 50,000 × 50,000 pixels. Decoding it
/// would need 7.5 GB, so the header must be rejected before allocation.
List<int> hugeBmpHeader() {
  final data = ByteData(54);
  data.setUint8(0, 0x42);
  data.setUint8(1, 0x4D);
  data.setUint32(2, 54, Endian.little);
  data.setUint32(10, 54, Endian.little);
  data.setUint32(14, 40, Endian.little);
  data.setInt32(18, 50000, Endian.little);
  data.setInt32(22, 50000, Endian.little);
  data.setUint16(26, 1, Endian.little);
  data.setUint16(28, 24, Endian.little);
  return data.buffer.asUint8List();
}

void main() {
  late Directory tmp;
  late Directory coverCache;

  setUp(() async {
    tmp = await Directory.systemTemp.createTemp('folio_cover_test_');
    coverCache = Directory(p.join(tmp.path, 'covers'));
  });

  tearDown(() async {
    if (await tmp.exists()) await tmp.delete(recursive: true);
  });

  CoverService service() => CoverService(cacheRoot: coverCache);

  Book bookFor(File file) =>
      Book(path: file.path, title: 'Title', author: 'Author');

  Future<File> writeWithCover(List<int> bytes, {String name = 'book.epub'}) {
    return EpubFixture.write(tmp, <String, Object>{
      ...epub2Entries(),
      'OEBPS/images/Cover.JPG': bytes,
    }, name: name);
  }

  test('creates a ~300px wide thumbnail and reuses it', () async {
    final book = bookFor(await writeWithCover(coverBytes()));

    final first = await service().thumbnailFor(book);
    expect(first, isNotNull);
    final file = File(first!);
    expect(file.existsSync(), isTrue);

    final decoded = img.decodeImage(await file.readAsBytes());
    expect(decoded, isNotNull);
    expect(decoded!.width, 300);
    expect(decoded.height, 450);

    final modified = await file.lastModified();
    await Future<void>.delayed(const Duration(milliseconds: 20));
    final second = await service().thumbnailFor(book);
    expect(second, first);
    expect(await File(second!).lastModified(), modified);
  });

  test('does not upscale a small cover', () async {
    final book = bookFor(
      await writeWithCover(coverBytes(width: 120, height: 180)),
    );
    final path = await service().thumbnailFor(book);
    final decoded = img.decodeImage(await File(path!).readAsBytes());
    expect(decoded!.width, 120);
  });

  test('a changed book gets a fresh thumbnail', () async {
    final book = bookFor(await writeWithCover(coverBytes()));
    final first = await service().thumbnailFor(book);

    await Future<void>.delayed(const Duration(milliseconds: 20));
    await writeWithCover(coverBytes(width: 500, height: 700, shade: 220));
    final second = await service().thumbnailFor(book);

    expect(second, isNotNull);
    expect(second, isNot(first));
    expect(File(second!).existsSync(), isTrue);
  });

  test('unwraps an SVG cover page to its raster image', () async {
    final opf = epub3Opf.replaceFirst(
      'href="images/cover.png" media-type="image/png"',
      'href="images/cover.svg" media-type="image/svg+xml"',
    );
    final file = await EpubFixture.write(tmp, <String, Object>{
      ...epub3Entries(opf: opf),
      'OEBPS/images/cover.svg':
          '<svg xmlns="http://www.w3.org/2000/svg" '
          'xmlns:xlink="http://www.w3.org/1999/xlink" '
          'viewBox="0 0 600 900">'
          '<image width="600" height="900" xlink:href="cover.png"/>'
          '</svg>',
      'OEBPS/images/cover.png': coverBytes(),
    });

    final path = await service().thumbnailFor(bookFor(file));
    expect(path, isNotNull);
    expect(File(path!).existsSync(), isTrue);
  });

  test('returns null for a book without a cover', () async {
    final opf = epub2Opf.replaceFirst(
      '    <meta name="cover" content="cover-img"/>\n',
      '',
    );
    final chapter = chapterOne.replaceFirst(
      '<p><img src="../images/pic.jpg" alt="pic"/></p>',
      '',
    );
    final entries = epub2Entries(opf: opf)..remove('OEBPS/images/pic.jpg');
    final file = await EpubFixture.write(tmp, <String, Object>{
      ...entries,
      'OEBPS/text/ch1.xhtml': chapter,
    });

    expect(await service().thumbnailFor(bookFor(file)), isNull);
  });

  test('returns null for a corrupt cover image', () async {
    final file = await writeWithCover(<int>[1, 2, 3, 4]);
    expect(await service().thumbnailFor(bookFor(file)), isNull);
  });

  test('the budget guard rejects an oversized header without decoding', () {
    expect(coverImageFitsBudget(hugeBmpHeader()), isFalse);
    expect(coverImageFitsBudget(coverBytes()), isTrue);
    expect(coverImageFitsBudget(const [1, 2, 3, 4]), isFalse);
  });

  test('a cover above the pixel budget gets the no-cover marker', () async {
    final book = bookFor(
      await writeWithCover(hugeBmpHeader(), name: 'huge.epub'),
    );

    expect(await service().thumbnailFor(book), isNull);

    final markers = coverCache
        .listSync(recursive: true)
        .whereType<File>()
        .where((file) => file.path.endsWith('.none'));
    expect(markers, hasLength(1));
  });

  test('returns null for a corrupt book', () async {
    final file = File(p.join(tmp.path, 'broken.epub'));
    await file.writeAsBytes([1, 2, 3]);
    expect(await service().thumbnailFor(bookFor(file)), isNull);
  });

  test('clearCache removes generated thumbnails', () async {
    final book = bookFor(await writeWithCover(coverBytes()));
    final serviceUnderTest = service();
    final path = await serviceUnderTest.thumbnailFor(book);
    expect(File(path!).existsSync(), isTrue);

    await serviceUnderTest.clearCache();
    expect(File(path).existsSync(), isFalse);
  });

  List<File> markers() => coverCache.existsSync()
      ? coverCache
            .listSync(recursive: true)
            .whereType<File>()
            .where((file) => file.path.endsWith('.none'))
            .toList()
      : const <File>[];

  /// Permission bits do not stop root, so tests that rely on them are
  /// skipped there instead of passing for the wrong reason.
  bool permissionsAreEnforced(Directory scratch) {
    if (Platform.isWindows) return false;
    final probe = Directory(p.join(scratch.path, 'probe'))..createSync();
    Process.runSync('chmod', ['555', probe.path]);
    try {
      File(p.join(probe.path, 'x')).writeAsStringSync('x');
      return false;
    } on FileSystemException {
      return true;
    } finally {
      Process.runSync('chmod', ['755', probe.path]);
      probe.deleteSync(recursive: true);
    }
  }

  test('a temporary read failure does not leave a permanent marker', () async {
    if (!permissionsAreEnforced(tmp)) {
      markTestSkipped('file permissions are not enforced');
      return;
    }
    final book = bookFor(await writeWithCover(coverBytes()));
    Process.runSync('chmod', ['000', book.path]);
    addTearDown(() => Process.runSync('chmod', ['644', book.path]));

    final covers = service();
    expect(await covers.thumbnailFor(book), isNull);
    expect(markers(), isEmpty);

    Process.runSync('chmod', ['644', book.path]);
    expect(await covers.thumbnailFor(book), isNotNull);
  });

  test('a file that is not a ZIP is remembered as having no cover', () async {
    final broken = File(p.join(tmp.path, 'not-a-zip.epub'));
    await broken.writeAsBytes([1, 2, 3, 4]);

    expect(await service().thumbnailFor(bookFor(broken)), isNull);
    expect(markers(), hasLength(1));
  });

  test('a malformed package is not read again on every visit', () async {
    final file = await EpubFixture.write(tmp, <String, Object>{
      ...epub2Entries(opf: '<package><metadata>'),
    }, name: 'bad-opf.epub');
    final book = bookFor(file);

    // The marker is what stops the next card build from unzipping and
    // parsing the book again.
    expect(await service().thumbnailFor(book), isNull);
    expect(markers(), hasLength(1));
  });

  test('a thumbnail that cannot be written leaves no marker', () async {
    final book = bookFor(await writeWithCover(coverBytes()));
    final stat = await File(book.path).stat();
    final key = sha1
        .convert(
          utf8.encode(
            '${p.normalize(p.absolute(book.path))}|'
            '${stat.size}:${stat.modified.millisecondsSinceEpoch}|v1',
          ),
        )
        .toString();
    // A directory where the thumbnail goes makes the final rename fail while
    // the folder stays writable: the same path as a full disk or a folder
    // removed mid-write, with the cover itself perfectly decodable.
    final blocker = Directory(p.join(coverCache.path, '$key.jpg'));
    await blocker.create(recursive: true);

    final covers = service();
    expect(await covers.thumbnailFor(book), isNull);
    expect(markers(), isEmpty);

    await blocker.delete();
    final path = await covers.thumbnailFor(book);
    expect(path, isNotNull);
    expect(File(path!).existsSync(), isTrue);
  });

  test('clearing the cache during a build never marks the book', () async {
    final book = bookFor(await writeWithCover(coverBytes()));
    final covers = service();

    final building = covers.thumbnailFor(book);
    await covers.clearCache();
    await building;

    expect(markers(), isEmpty);
    final path = await covers.thumbnailFor(book);
    expect(path, isNotNull);
    expect(File(path!).existsSync(), isTrue);
  });

  test('a readable book without a cover does leave a marker', () async {
    final opf = epub2Opf.replaceFirst(
      '    <meta name="cover" content="cover-img"/>\n',
      '',
    );
    final chapter = chapterOne.replaceFirst(
      '<p><img src="../images/pic.jpg" alt="pic"/></p>',
      '',
    );
    final entries = epub2Entries(opf: opf)..remove('OEBPS/images/pic.jpg');
    final file = await EpubFixture.write(tmp, <String, Object>{
      ...entries,
      'OEBPS/text/ch1.xhtml': chapter,
    }, name: 'no-cover.epub');

    expect(await service().thumbnailFor(bookFor(file)), isNull);

    final markers = coverCache
        .listSync(recursive: true)
        .whereType<File>()
        .where((candidate) => candidate.path.endsWith('.none'));
    expect(markers, hasLength(1));
  });
  test('a temporary storage failure is retried on the next request', () async {
    final book = bookFor(await writeWithCover(coverBytes()));
    // A file where the cache directory should be makes creating the
    // destination fail, which is the "storage is temporarily unavailable"
    // path: it must not be remembered for the whole session.
    await coverCache.parent.create(recursive: true);
    await File(coverCache.path).writeAsString('not a directory');

    final covers = service();
    expect(await covers.thumbnailFor(book), isNull);

    await File(coverCache.path).delete();
    final path = await covers.thumbnailFor(book);

    expect(path, isNotNull);
    expect(File(path!).existsSync(), isTrue);
  });

  test('reusing a thumbnail refreshes its last-used time', () async {
    final book = bookFor(await writeWithCover(coverBytes()));
    final covers = service();
    final path = await covers.thumbnailFor(book);
    final file = File(path!);
    final old = DateTime.now().subtract(const Duration(days: 40));
    await file.setLastModified(old);

    final reused = await covers.thumbnailFor(book);

    expect(reused, path);
    expect(
      (await file.lastModified()).isAfter(old.add(const Duration(days: 1))),
      isTrue,
    );
  });
}
