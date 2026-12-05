import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'dart:isolate';

import 'package:crypto/crypto.dart';
import 'package:flutter/foundation.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:image/image.dart' as img;
import 'package:path/path.dart' as p;
import 'package:path_provider/path_provider.dart';

import '../epub/epub_cover.dart';
import '../models/book.dart';

/// Resolves book covers into small JPEG thumbnails on disk.
///
/// Covers are produced lazily by the library cards, so opening a folder with
/// hundreds of books never extracts or decodes them all. The thumbnail name
/// includes the EPUB's path, size and modification time: a changed book gets a
/// new thumbnail, while an unchanged one is reused forever.
class CoverService {
  CoverService({
    Directory? cacheRoot,
    this.thumbnailWidth = 300,
    this.maxConcurrent = 2,
  }) : _cacheRoot = cacheRoot;

  final Directory? _cacheRoot;
  final int thumbnailWidth;

  /// Extraction + decoding are CPU/IO heavy, so only a couple of cards may
  /// work at once. The rest wait and the grid stays responsive.
  final int maxConcurrent;

  Future<Directory>? _resolvedRoot;
  int _running = 0;
  final List<Completer<void>> _waiting = [];
  final Map<String, _CachedCover> _memo = {};
  final Map<String, Future<String?>> _inFlight = {};

  /// Bumped by [clearCache]. A build that started before a clear must not
  /// write a `.none` marker or a memo entry afterwards: the clear can delete
  /// its thumbnail mid-way, and that is not a property of the book.
  int _generation = 0;

  /// Notifies after [clearCache], so cards on screen ask for their cover
  /// again instead of pointing at a deleted thumbnail.
  Listenable get cleared => _cleared;
  final ValueNotifier<int> _cleared = ValueNotifier(0);

  Future<Directory> _root() async {
    final injected = _cacheRoot;
    if (injected != null) return injected;
    return _resolvedRoot ??= () async {
      final base = await getApplicationCacheDirectory();
      return Directory(p.join(base.path, 'folio_covers'));
    }();
  }

  Future<Directory> cacheDirectory() => _root();

  /// Returns the thumbnail path for [book], or null when the book has no
  /// usable cover. Never throws: a broken book just keeps its placeholder.
  Future<String?> thumbnailFor(Book book) async {
    final file = File(book.path);
    late final FileStat stat;
    try {
      if (!await file.exists()) return null;
      stat = await file.stat();
    } on FileSystemException {
      return null;
    }

    final signature = '${stat.size}:${stat.modified.millisecondsSinceEpoch}';
    final memo = _memo[book.path];
    if (memo != null && memo.signature == signature) {
      final cached = memo.path;
      if (cached != null) await _touch(File(cached));
      return cached;
    }

    final root = await _root();
    final key = sha1
        .convert(
          utf8.encode('${p.normalize(p.absolute(book.path))}|$signature|v1'),
        )
        .toString();
    final destination = p.join(root.path, '$key.jpg');

    final running = _inFlight[book.path];
    if (running != null) return running;

    final generation = _generation;
    final future = _build(
      bookPath: book.path,
      destination: destination,
      generation: generation,
    );
    _inFlight[book.path] = future;
    try {
      final result = await future;
      // Only a real thumbnail is safe to remember. A null can mean "this book
      // has no cover" (the `.none` marker covers that case on disk) or a
      // temporary storage/isolate failure that must be retried next time.
      if (result != null && generation == _generation) {
        _memo[book.path] = _CachedCover(signature, result);
      }
      return result;
    } finally {
      _inFlight.remove(book.path);
    }
  }

  /// Cache maintenance prunes thumbnails by modification time, so a reused
  /// cover must look recently used. Writing the timestamp at most once a day
  /// keeps a library open from touching every card.
  static Future<void> _touch(File file) async {
    try {
      final stat = await file.stat();
      if (DateTime.now().difference(stat.modified) < const Duration(days: 1)) {
        return;
      }
      await file.setLastModified(DateTime.now());
    } on FileSystemException {
      // A read-only cache still serves the existing thumbnail.
    }
  }

  Future<String?> _build({
    required String bookPath,
    required String destination,
    required int generation,
  }) async {
    // A zero-byte sidecar records "this book has no usable cover", so opening
    // the same folder again does not unzip and decode it every time.
    final missingMarker = File('$destination.none');
    try {
      final existing = File(destination);
      if (await existing.exists()) {
        await _touch(existing);
        return destination;
      }
      if (await missingMarker.exists()) {
        await _touch(missingMarker);
        return null;
      }

      final targetWidth = thumbnailWidth;
      final rendered = await _withSlot(() async {
        // Read only the container, package document and cover entry: the book
        // itself is never extracted, so browsing the library stays cheap.
        final cover = await Isolate.run(() => readEpubCoverStrict(bookPath));
        if (cover == null) return false;
        await Directory(p.dirname(destination)).create(recursive: true);
        // Storage errors while writing the thumbnail are thrown from the
        // isolate and land in the catch below; only `false` means the image
        // itself is unusable.
        return Isolate.run(
          () => _renderThumbnail(
            bytes: cover.bytes,
            destinationPath: destination,
            width: targetWidth,
          ),
        );
      });
      if (rendered) {
        if (await File(destination).exists()) return destination;
        // The thumbnail was written and then removed, e.g. by "Clear cache"
        // while the grid was still loading. Try again next time.
        return null;
      }
      // Reaching this point means the EPUB was read successfully. Either it
      // has no cover or the image bytes are not decodable; both are stable
      // properties of this file, so remembering the answer is safe, unless
      // the cache was cleared meanwhile.
      if (generation == _generation) await _writeMissingMarker(missingMarker);
      return null;
    } catch (e) {
      // Storage, isolate and memory failures are temporary. Writing `.none`
      // here made the book show a placeholder until the file changed.
      debugPrint('Folio: no cover for $bookPath ($e)');
      return null;
    }
  }

  Future<void> _writeMissingMarker(File marker) async {
    try {
      await marker.parent.create(recursive: true);
      await marker.writeAsBytes(const []);
    } catch (_) {
      // The marker only saves work; failing to write it is harmless.
    }
  }

  Future<T> _withSlot<T>(Future<T> Function() action) async {
    while (_running >= maxConcurrent) {
      final completer = Completer<void>();
      _waiting.add(completer);
      await completer.future;
    }
    _running++;
    try {
      return await action();
    } finally {
      _running--;
      if (_waiting.isNotEmpty) _waiting.removeAt(0).complete();
    }
  }

  /// Deletes every generated thumbnail (used when the cache is cleared).
  Future<void> clearCache() async {
    _generation++;
    _memo.clear();
    try {
      final root = await _root();
      if (!await root.exists()) return;
      try {
        await root.delete(recursive: true);
      } on FileSystemException {
        // One locked or unreadable entry must not keep every other
        // thumbnail; delete what can be deleted.
        await for (final entity in root.list(followLinks: false)) {
          try {
            await entity.delete(recursive: true);
          } on FileSystemException {
            // Left for the age-based prune.
          }
        }
      }
    } finally {
      _cleared.value = _generation;
    }
  }
}

class _CachedCover {
  const _CachedCover(this.signature, this.path);
  final String signature;
  final String? path;
}

/// The largest cover, in pixels, that is worth decoding. A broken or hostile
/// book can declare a 50,000 × 50,000 cover; decoding it would need gigabytes
/// and may get the whole app killed, so the header is checked first.
const int _maxCoverPixels = 40 * 1000 * 1000;

/// Whether [bytes] describe a cover small enough to decode.
///
/// Only the header is parsed, so this is cheap even for absurd dimensions.
@visibleForTesting
bool coverImageFitsBudget(List<int> bytes) {
  final data = bytes is Uint8List ? bytes : Uint8List.fromList(bytes);
  final info = img.findDecoderForData(data)?.startDecode(data);
  if (info == null || info.width <= 0 || info.height <= 0) return false;
  return info.width * info.height <= _maxCoverPixels;
}

/// Runs in an isolate: decode, orient, resize and re-encode the cover.
///
/// Returns false only when the image cannot be decoded, which is a stable
/// property of the book. A failure to write the thumbnail (disk full, the
/// cache folder deleted by "Clear cache") is thrown instead: catching it here
/// made the caller store a permanent "no cover" marker for a temporary error.
bool _renderThumbnail({
  required List<int> bytes,
  required String destinationPath,
  required int width,
}) {
  final List<int> encoded;
  try {
    final data = bytes is Uint8List ? bytes : Uint8List.fromList(bytes);
    if (!coverImageFitsBudget(data)) return false;
    final decoded = img.decodeImage(data);
    if (decoded == null) return false;
    final oriented = img.bakeOrientation(decoded);
    final resized = oriented.width <= width
        ? oriented
        : img.copyResize(oriented, width: width);
    encoded = img.encodeJpg(resized, quality: 82);
  } catch (_) {
    return false;
  }
  final temporary = File('$destinationPath.tmp');
  try {
    temporary.writeAsBytesSync(encoded, flush: true);
    temporary.renameSync(destinationPath);
  } catch (_) {
    try {
      if (temporary.existsSync()) temporary.deleteSync();
    } catch (_) {
      // Cache maintenance removes a leftover temporary file later.
    }
    rethrow;
  }
  return true;
}

final coverServiceProvider = Provider<CoverService>((ref) => CoverService());
