import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../epub/epub.dart';
import 'cache_maintenance.dart';
import 'cover_service.dart';

/// Owns the two disposable caches: extracted books and cover thumbnails.
class CacheService {
  CacheService({EpubLoader? epubLoader, CoverService? coverService})
    : _epub = epubLoader ?? EpubLoader(),
      _covers = coverService ?? CoverService();

  final EpubLoader _epub;
  final CoverService _covers;

  /// Age-based cleanup run at startup. Never throws.
  Future<int> prune() async {
    try {
      return await pruneLibraryCaches(
        epubRoot: await _epub.cacheDirectory(),
        coversRoot: await _covers.cacheDirectory(),
      );
    } catch (_) {
      return 0;
    }
  }

  /// Removes every cache entry except the extractions of open books.
  ///
  /// Both caches are always attempted: a failure in the covers must not keep
  /// the extracted books. The first error is rethrown afterwards so the caller
  /// can tell the user that the cache was not fully cleared.
  Future<void> clear({Set<String> keepBookPaths = const {}}) async {
    Object? failure;
    StackTrace? failureStack;
    try {
      await _covers.clearCache();
    } catch (error, stack) {
      failure = error;
      failureStack = stack;
    }
    try {
      await _epub.clearCache(keepBookPaths: keepBookPaths);
    } catch (error, stack) {
      failure ??= error;
      failureStack ??= stack;
    }
    if (failure != null) Error.throwWithStackTrace(failure, failureStack!);
  }
}

final cacheServiceProvider = Provider<CacheService>((ref) {
  return CacheService(coverService: ref.read(coverServiceProvider));
});

/// The books every mounted reader is showing.
///
/// Readers can be stacked (a book opened from another app is pushed over the
/// one already open), and "Clear cache" must keep the extraction of each of
/// them, not only the top one. A count per path lets the same book be open
/// twice. Nothing listens to it, so it is a plain object rather than state.
class OpenBookRegistry {
  final Map<String, int> _counts = {};

  void open(String path) => _counts[path] = (_counts[path] ?? 0) + 1;

  void close(String path) {
    final count = _counts[path];
    if (count == null) return;
    if (count <= 1) {
      _counts.remove(path);
    } else {
      _counts[path] = count - 1;
    }
  }

  Set<String> get paths => Set.unmodifiable(_counts.keys);
}

final openBookRegistryProvider = Provider<OpenBookRegistry>(
  (ref) => OpenBookRegistry(),
);
