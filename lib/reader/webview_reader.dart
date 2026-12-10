import 'dart:async';
import 'dart:convert';

import 'package:flutter/foundation.dart';
import 'package:material_ui/material_ui.dart';
import 'package:flutter/services.dart' show rootBundle;
import 'package:flutter_inappwebview/flutter_inappwebview.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:path/path.dart' as p;

import '../epub/chapter_html.dart';
import '../epub/epub.dart';
import '../epub/href_resolver.dart';
import '../models/app_settings.dart';
import '../utils/theme_utils.dart';
import 'chapter_transfer_queue.dart';
import 'reader_content_controller.dart';
import 'reader_fonts.dart';
import 'webview_security.dart';

/// Event reported by the WebView while the reader moves through a book.
class ReaderProgressEvent {
  const ReaderProgressEvent({
    required this.chapterIndex,
    required this.progress,
    required this.page,
    required this.pages,
    this.element,
  });

  final int chapterIndex;
  final double progress;
  final int page;
  final int pages;
  final String? element;
}

/// Reads a numeric bridge field without throwing on malformed payloads.
num? _num(Object? value) => value is num ? value : null;

/// Reads a string bridge field without throwing on malformed payloads.
String? _string(Object? value) => value is String ? value : null;

/// Parses a `progress` bridge message, rejecting the shell's pre-chapter
/// placeholder (`chapterIndex: -1`) and malformed payloads.
ReaderProgressEvent? progressEventFromMessage(Map<String, dynamic> message) {
  if (message['type'] != 'progress') return null;
  final chapter = _num(message['chapterIndex'])?.toInt() ?? -1;
  if (chapter < 0) return null;
  final rawProgress = _num(message['progress'])?.toDouble() ?? 0;
  final progress = rawProgress.isFinite
      ? rawProgress.clamp(0.0, 1.0).toDouble()
      : 0.0;
  final page = _num(message['page'])?.toInt() ?? 1;
  final pages = _num(message['pages'])?.toInt() ?? 1;
  final element = _string(message['element']);
  return ReaderProgressEvent(
    chapterIndex: chapter,
    progress: progress,
    page: page < 1 ? 1 : page,
    pages: pages < 1 ? 1 : pages,
    element: element != null && element.isNotEmpty ? element : null,
  );
}

/// Returns the message shown when [href] uses a scheme Folio cannot open, or
/// null when the link is a candidate for a book-internal file reference.
String? unsupportedLinkMessage(String href) {
  final uri = Uri.tryParse(href);
  if (uri == null) return null;
  if (uri.scheme == 'http' || uri.scheme == 'https') {
    return 'External links are not opened by Folio.';
  }
  if (uri.scheme == 'mailto' || uri.scheme == 'tel') {
    return '${uri.scheme} links are not opened by Folio.';
  }
  return null;
}

class ReaderCallbacks {
  const ReaderCallbacks({
    this.onProgress,
    this.onPage,
    this.onChapterChanged,
    this.onToggleChrome,
    this.onAutoScroll,
    this.onBoundary,
    this.onReady,
    this.onError,
    this.onHistoryChanged,
  });

  final void Function(ReaderProgressEvent event)? onProgress;
  final void Function(int page, int pages)? onPage;
  final void Function(int chapterIndex)? onChapterChanged;
  final VoidCallback? onToggleChrome;
  final void Function(bool running, int speed)? onAutoScroll;
  final void Function(int direction)? onBoundary;
  final VoidCallback? onReady;
  final void Function(String message)? onError;

  /// Whether the reader can jump back to a position it visited by following a
  /// link or a table-of-contents entry.
  final void Function(bool canGoBack)? onHistoryChanged;
}

/// Tracks which family is baked into the current shell and which family has
/// actually been injected into the live WebView.
///
/// A renderer crash replaces the WebView with one built from the old shell.
/// Resetting only the injected family makes `_onLoadStop` inject the current
/// family again.
@visibleForTesting
class ReaderFontFacesState {
  String? _shellFamily;
  String? _injectedFamily;

  void shellBuilt(String family) {
    _shellFamily = family;
    _injectedFamily = family;
  }

  bool needsInjection(String family) => _injectedFamily != family;

  void markInjected(String family) {
    _injectedFamily = family;
  }

  void rendererLost() {
    _injectedFamily = _shellFamily;
  }
}

/// The Android reader: one WebView shell that receives chapter HTML from Dart.
///
/// Chapters are swapped inside the document instead of navigating, so moving
/// between chapters never reloads or flashes the WebView.
class WebViewReader extends ConsumerStatefulWidget {
  const WebViewReader({
    super.key,
    required this.document,
    required this.settings,
    required this.callbacks,
    required this.controller,
    this.initialChapter = 0,
    this.initialProgress = 0,
    this.initialElement,
  });

  final EpubDocument document;
  final AppSettings settings;
  final ReaderCallbacks callbacks;
  final ReaderContentController controller;
  final int initialChapter;
  final double initialProgress;
  final String? initialElement;

  @override
  ConsumerState<WebViewReader> createState() => WebViewReaderState();
}

class WebViewReaderState extends ConsumerState<WebViewReader>
    implements ReaderViewBackend {
  InAppWebViewController? _controller;
  String? _shellHtml;
  final ReaderFontFacesState _fonts = ReaderFontFacesState();

  /// Bumped by every font injection attempt so an older chunked write cannot
  /// interleave with a newer family's stylesheet.
  int _fontInjectionGeneration = 0;
  bool _shellReady = false;
  bool _shellLoaded = false;
  bool _loadingChapter = false;
  int _currentChapter = 0;
  int _requestedChapter = -1;
  int? _pendingChapter;
  double _pendingProgress = 0;
  String? _pendingElement;
  int _pendingTurn = 0;
  double _lastProgress = 0;
  String? _lastElement;

  Timer? _settingsTimer;

  /// The settings the reader last pushed to the page. Debounced reflows compare
  /// against this instead of the previous widget build, which may have been
  /// superseded several slider ticks ago.
  AppSettings? _appliedSettings;

  /// Values used by `_onLoadStop` to restore the reader after the shell
  /// reloads. Only chapter loads and real progress events update them; the
  /// shell's pre-chapter placeholder never reaches them.
  double _restoreProgress = 0;
  String? _restoreElement;
  bool _autoScrollRunning = false;
  int _autoScrollSpeed = 40;

  /// Brightness captured during the last build. `_onLoadStop` can complete
  /// after the reader closed, when reading `MediaQuery` would throw.
  Brightness _brightness = Brightness.light;

  /// Incremented after the WebView renderer dies so a fresh platform view is
  /// created instead of leaving the reader on a blank page.
  int _webViewGeneration = 0;

  /// Incremented for every chapter load. The renderer death handler bumps it
  /// too, so an in-flight load that finishes afterwards cannot clear the
  /// "loading" flag of the replacement load or drain its queued chapter.
  int _chapterLoadGeneration = 0;

  /// Keeps each `evaluateJavascript` call small. A single-file book can have
  /// chapters several megabytes long, and handing all of that to the
  /// JavaScript bridge at once can exhaust it.
  static const _maxScriptChunk = 128 * 1024;

  final Map<int, ChapterContent> _chapterCache = {};
  static const _cacheLimit = 4;

  /// Chapters being prepared, so a prefetch and the load that needs the same
  /// chapter share one isolate run instead of preparing it twice.
  final Map<int, Future<ChapterContent>> _chapterLoads = {};

  /// Times the steps between opening the reader and the first chapter on
  /// screen. Logged once with `debugPrint`, which reaches `logcat` (tag
  /// `flutter`) in release builds too; `dart:developer`'s `log` does not, as
  /// it only feeds the VM service, which release builds do not have.
  final Stopwatch _openClock = Stopwatch()..start();
  final List<String> _openSteps = [];

  void _markOpen(String step) {
    if (!_openClock.isRunning) return;
    _openSteps.add('$step ${_openClock.elapsedMilliseconds} ms');
  }

  /// Serialises chapter transfers: JavaScript has a single chapter buffer, so
  /// two in-flight sends would interleave their chunks.
  final ChapterTransferQueue _transfers = ChapterTransferQueue();

  @override
  void initState() {
    super.initState();
    widget.controller.attach(this);
    _currentChapter = widget.initialChapter;
    _requestedChapter = widget.initialChapter;
    _lastProgress = widget.initialProgress;
    _lastElement = widget.initialElement;
    _restoreProgress = widget.initialProgress;
    _restoreElement = widget.initialElement;
    _appliedSettings = widget.settings;
    _loadShell();
    // Creating the platform WebView and loading the shell takes a while.
    // Prepare the first chapter meanwhile instead of only once the shell is
    // ready; `_loadChapter` then picks up the same future.
    _background(
      _contentFor(widget.initialChapter)
          .then((_) => _markOpen('chapter prepared')),
    );
  }

  @override
  void didUpdateWidget(covariant WebViewReader oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.document.filePath != widget.document.filePath) {
      _chapterCache.clear();
      _chapterLoads.clear();
      _loadChapter(
        widget.initialChapter,
        progress: widget.initialProgress,
        element: widget.initialElement,
      );
      return;
    }
    if (oldWidget.settings == widget.settings) return;

    final previous = _appliedSettings ?? oldWidget.settings;
    final next = widget.settings;
    final modeChanged = previous.readerMode != next.readerMode;
    final typographyChanged =
        previous.fontSize != next.fontSize ||
        previous.lineHeight != next.lineHeight ||
        previous.fontFamily != next.fontFamily ||
        previous.textAlign != next.textAlign ||
        previous.hyphenation != next.hyphenation ||
        previous.readingMode != next.readingMode;
    final marginChanged = previous.marginHorizontal != next.marginHorizontal;

    // A slider emits a value per pixel. Applying every one started a new
    // reflow while the previous one was still running; coalesce to the last.
    _settingsTimer?.cancel();
    _settingsTimer = Timer(const Duration(milliseconds: 120), () {
      if (!mounted) return;
      _appliedSettings = widget.settings;
      _background(
        _applySettingsAndRestore(
          modeChanged: modeChanged,
          reflow: typographyChanged || marginChanged,
        ),
      );
    });
  }

  Future<void> _applySettingsAndRestore({
    required bool modeChanged,
    required bool reflow,
  }) async {
    await _ensureFontFaces();
    // Every setting lives in the same object, so pushing the whole settings
    // object also applies tap zones, swipe, page animation and auto-scroll
    // options without reopening the book.
    await _applySettingsToPage();
    if (modeChanged) {
      // Multi-column and scrolling layouts need a fresh chapter document.
      await _loadChapter(
        _currentChapter,
        progress: _lastProgress,
        element: _lastElement,
      );
      return;
    }
    if (!reflow) return;
    await _goToProgress(_lastProgress, _lastElement);
  }

  Future<void> _loadShell() async {
    try {
      final css = await rootBundle.loadString('assets/reader/reader.css');
      final js = normalizeReaderScript(
        await rootBundle.loadString('assets/reader/reader.js'),
      );
      var family = widget.settings.fontFamily;
      var fonts = await readerFontFaceCss(family);
      if (!mounted) return;
      // The setting may have changed while the assets decoded.
      if (family != widget.settings.fontFamily) {
        family = widget.settings.fontFamily;
        fonts = await readerFontFaceCss(family);
        if (!mounted) return;
      }
      _markOpen('shell built');
      setState(() {
        _fonts.shellBuilt(family);
        _shellHtml =
            '''
<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no">
<meta http-equiv="Content-Security-Policy" content="${readerContentSecurityPolicy(js)}">
<style id="folio-font-faces">$fonts</style>
<style>$css</style>
</head>
<body>
<div id="folio-viewport">
  <div id="folio-scroll"><div id="folio-content"></div></div>
</div>
<div id="folio-head" style="display:none"></div>
<script>$js</script>
</body>
</html>''';
      });
    } catch (e) {
      widget.callbacks.onError?.call('Could not load the reader engine: $e');
    }
  }

  Future<void> _onLoadStop(InAppWebViewController controller) async {
    _markOpen('shell loaded');
    _shellLoaded = true;
    _shellReady = true;
    // A settings change during shell construction may have selected another
    // family; make sure the shell has the matching bytes before it is used.
    await _ensureFontFaces();
    if (!mounted) return;
    await controller.evaluateJavascript(
      source: 'folio.init(${jsonEncode(_settingsJson())});',
    );
    _markOpen('reader initialised');
    if (!mounted) return;
    widget.callbacks.onReady?.call();
    await _loadChapter(
      _requestedChapter < 0 ? 0 : _requestedChapter,
      progress: _restoreProgress,
      element: _restoreElement,
    );
  }

  Map<String, dynamic> _settingsJson() {
    final settings = widget.settings;
    // `_onLoadStop` can complete after the reader closed. Reading MediaQuery
    // here used to throw; `_brightness` was captured during the last build.
    final brightness = _brightness;
    return {
      'mode': settings.readerMode == ReaderMode.book ? 'book' : 'scroll',
      'fontSize': settings.fontSize,
      'lineHeight': settings.lineHeight,
      'fontFamily': readerFontStack(settings.fontFamily),
      'textAlign': settings.textAlign == TextAlign.justify
          ? 'justify'
          : settings.textAlign == TextAlign.center
          ? 'center'
          : settings.textAlign == TextAlign.right
          ? 'right'
          : 'left',
      'hyphenation': settings.hyphenation,
      'margin': settings.marginHorizontal,
      'foreground':
          '#${readerTextColor(settings.readingMode, brightness).toARGB32().toRadixString(16).padLeft(8, '0').substring(2)}',
      'pageAnimation': settings.pageAnimation,
      'tapZones': settings.tapZones,
      'tapZoneWidth': settings.tapZoneWidth,
      'swipe': settings.swipeToTurnPage,
      'tapToStartStop': settings.tapToStartStop,
      'scrollSpeed': settings.autoScrollSpeed,
      'autoStart': settings.scrollAutoStart,
    };
  }

  /// Swaps the embedded `@font-face` rules when the reader font changes.
  ///
  /// Bundled fonts are only ever injected for a family we ship, never for a
  /// name coming from the book.
  Future<void> _ensureFontFaces() async {
    final family = widget.settings.fontFamily;
    if (!_fonts.needsInjection(family)) return;
    final controller = _controller;
    // Do not record the family yet: the shell may already have been built with
    // the previous one and has not loaded, so `_onLoadStop` must still inject
    // the new rules once it is ready.
    if (controller == null || !_shellReady) return;
    final chunks = await readerFontFaceCssRules(family);
    if (!mounted ||
        widget.settings.fontFamily != family ||
        !identical(controller, _controller) ||
        !_shellReady) {
      return;
    }
    // Claim the stylesheet only once the bytes are ready, so a newer attempt
    // that fails to load them cannot cancel this one.
    final generation = ++_fontInjectionGeneration;
    for (var i = 0; i < chunks.length; i++) {
      await controller.evaluateJavascript(
        source: 'folio.setFontFaces(${jsonEncode(chunks[i])}, ${i > 0});',
      );
      // A newer request owns the stylesheet now; stop appending to it.
      if (!mounted || generation != _fontInjectionGeneration) return;
    }
    _fonts.markInjected(family);
  }

  @override
  void dispose() {
    _settingsTimer?.cancel();
    widget.controller.detach(this);
    super.dispose();
  }

  Future<void> _applySettingsToPage() async {
    final controller = _controller;
    if (controller == null || !_shellReady) return;
    await controller.evaluateJavascript(
      source: 'folio.setSettings(${jsonEncode(_settingsJson())});',
    );
  }

  Future<ChapterContent?> _contentFor(int index) async {
    final document = widget.document;
    final chapter = document.documentAt(index);
    if (chapter == null) return null;
    final cached = _chapterCache[index];
    if (cached != null) return cached;
    final running = _chapterLoads[index];
    if (running != null) return running;

    final load = document.loadChapterContent(chapter);
    _chapterLoads[index] = load;
    final ChapterContent content;
    try {
      content = await load;
    } finally {
      if (identical(_chapterLoads[index], load)) _chapterLoads.remove(index);
    }
    // A chapter of the previous book must not be cached under this one.
    if (!identical(document, widget.document)) return content;
    _chapterCache[index] = content;
    while (_chapterCache.length > _cacheLimit) {
      _chapterCache.remove(_chapterCache.keys.first);
    }
    for (final missing in content.missingResources) {
      debugPrint('Folio: missing resource in ${chapter.href}: $missing');
    }
    return content;
  }

  Map<String, dynamic> _payload(
    int index,
    ChapterContent content, {
    double progress = 0,
    String? element,
    int turn = 0,
  }) {
    return {
      'index': index,
      'html': content.bodyHtml,
      'head': content.webStyleHtml,
      'bodyClass': content.bodyClass,
      'bodyStyle': content.bodyStyle,
      'bodyId': content.bodyId,
      'language': content.language,
      'direction': content.direction,
      'hasPrev': widget.document.previousReadingIndex(index) != null,
      'hasNext': widget.document.nextReadingIndex(index) != null,
      'progress': progress,
      'element': element,
      // 1 or -1 when the chapter replaces the current one because the reader
      // turned past its last or first page, so the shell can animate the turn.
      'turn': turn,
    };
  }

  Future<void> _loadChapter(
    int index, {
    double progress = 0,
    String? element,
    int turn = 0,
  }) async {
    if (widget.document.documentAt(index) == null) return;
    if (_loadingChapter) {
      // A fast page-turn or volume press arrived while the previous chapter
      // was still loading; run it as soon as the current one is installed.
      _pendingChapter = index;
      _pendingProgress = progress;
      _pendingElement = element;
      _pendingTurn = turn;
      return;
    }
    _loadingChapter = true;
    _requestedChapter = index;
    final generation = ++_chapterLoadGeneration;
    try {
      final ChapterContent? content;
      try {
        content = await _contentFor(index);
      } catch (e) {
        widget.callbacks.onError?.call('Could not load this chapter: $e');
        return;
      }
      if (content == null) return;
      // The renderer may have died while the chapter was being read. Its
      // replacement already restarted the load; do not install this content
      // over it.
      if (generation != _chapterLoadGeneration) return;
      _currentChapter = index;
      _lastProgress = progress;
      _lastElement = element;
      _restoreProgress = progress;
      _restoreElement = element;
      // `chapterReady` below is the authoritative notification: the chapter is
      // only usable once JavaScript has installed and restored it.
      if (!_shellReady || _controller == null) return;

      final payload = _payload(
        index,
        content,
        progress: progress,
        element: element,
        turn: turn,
      );
      final bodyHtml = content.bodyHtml;
      await _transfers.enqueue(
        (transferId) => _sendChapter(
          payload: payload,
          html: bodyHtml,
          transferId: transferId,
        ),
      );

      _markOpen('chapter sent');

      // Warm the next chapter without blocking the current one.
      final next = widget.document.nextReadingIndex(index);
      if (next != null) _background(_contentFor(next));
    } finally {
      // A stale load must not clear the flag of the load that replaced it.
      if (generation == _chapterLoadGeneration) {
        _loadingChapter = false;
        final pending = _pendingChapter;
        if (pending != null) {
          _pendingChapter = null;
          final pendingProgress = _pendingProgress;
          final pendingElement = _pendingElement;
          final pendingTurn = _pendingTurn;
          _pendingProgress = 0;
          _pendingElement = null;
          _pendingTurn = 0;
          _background(
            _loadChapter(
              pending,
              progress: pendingProgress,
              element: pendingElement,
              turn: pendingTurn,
            ),
          );
        }
      }
    }
  }

  /// Sends a chapter in small pieces so the JavaScript bridge never has to
  /// carry a multi-megabyte script string. [transferId] tags every piece so
  /// the shell can drop chunks that belong to an older transfer.
  Future<void> _sendChapter({
    required Map<String, dynamic> payload,
    required String html,
    required int transferId,
  }) async {
    final controller = _controller;
    if (controller == null || !_shellReady) return;
    payload.remove('html');
    payload['transferId'] = transferId;
    await controller.evaluateJavascript(
      source: 'folio.startChapter(${jsonEncode(payload)});',
    );
    _markOpen('chapter started');
    for (var start = 0; start < html.length; start += _maxScriptChunk) {
      final end = (start + _maxScriptChunk).clamp(0, html.length);
      await controller.evaluateJavascript(
        source:
            'folio.appendChapterHtml(${jsonEncode(html.substring(start, end))}, '
            '$transferId);',
      );
    }
    _markOpen('html sent');
    await controller.evaluateJavascript(
      source: 'folio.endChapter($transferId);',
    );
  }

  Future<void> _appendOrPrepend(int target, {required bool after}) async {
    final content = await _contentFor(target);
    if (content == null || _controller == null) return;
    final payload = _payload(target, content)
      ..['target'] = after ? 'append' : 'prepend';
    await _transfers.enqueue(
      (transferId) => _sendChapter(
        payload: payload,
        html: content.bodyHtml,
        transferId: transferId,
      ),
    );
  }

  Future<void> _handleLink(String href) async {
    final unsupported = unsupportedLinkMessage(href);
    if (unsupported != null) {
      widget.callbacks.onError?.call(unsupported);
      return;
    }
    final link = parseFileLink(href);
    if (link == null) return;
    final chapter = widget.document.allDocuments
        .where((c) => p.equals(c.path, link.path))
        .firstOrNull;
    if (chapter == null) {
      widget.callbacks.onError?.call(
        bookLinkErrorMessage(link.path, widget.document.rootDir),
      );
      return;
    }
    // History is recorded only once the link is known to open, like the
    // Linux reader does. Recording it in JavaScript on every click left a
    // Back entry for refused links (images, missing files), so Back did
    // nothing the first time it was pressed.
    await pushHistory();
    await loadChapter(chapter.index, progress: 0, element: link.fragment);
  }

  Future<void> _handleMessage(List<dynamic> arguments) async {
    if (arguments.isEmpty) return;
    final raw = arguments.first;
    if (raw is! Map) return;
    final message = Map<String, dynamic>.from(raw);
    switch (message['type']) {
      case 'progress':
        final event = progressEventFromMessage(message);
        if (event == null) break;
        _restoreProgress = event.progress;
        _restoreElement = event.element;
        _lastProgress = event.progress;
        _lastElement = event.element;
        // In scroll mode chapters are appended in place, so the visible
        // chapter is only known from the JS progress event. Keeping this in
        // sync lets the next `needChapter` request ask for the right chapter.
        _currentChapter = event.chapterIndex;
        widget.callbacks.onProgress?.call(event);
        break;
      case 'pages':
        widget.callbacks.onPage?.call(
          _num(message['page'])?.toInt() ?? 1,
          _num(message['pages'])?.toInt() ?? 1,
        );
        break;
      case 'atEnd':
        final next = widget.document.nextReadingIndex(_currentChapter);
        if (next == null) {
          widget.callbacks.onBoundary?.call(1);
        } else {
          await _loadChapter(next, progress: 0, turn: 1);
        }
        break;
      case 'atStart':
        final previous = widget.document.previousReadingIndex(_currentChapter);
        if (previous == null) {
          widget.callbacks.onBoundary?.call(-1);
        } else {
          await _loadChapter(previous, progress: 1, turn: -1);
        }
        break;
      case 'needChapter':
        // Use the chapter the scroll event actually came from. `_currentChapter`
        // can still point at the previous chapter while a load is in flight,
        // which appended the wrong neighbour.
        final direction = _num(message['direction'])?.toInt() == -1 ? -1 : 1;
        final from = _num(message['chapterIndex'])?.toInt() ?? _currentChapter;
        final target = direction > 0
            ? widget.document.nextReadingIndex(from)
            : widget.document.previousReadingIndex(from);
        if (target != null) {
          await _appendOrPrepend(target, after: direction > 0);
        }
        break;
      case 'link':
        final href = _string(message['href']);
        if (href != null && href.isNotEmpty) await _handleLink(href);
        break;
      case 'history':
        widget.callbacks.onHistoryChanged?.call(message['canGoBack'] == true);
        break;
      case 'restore':
        final index = _num(message['chapterIndex'])?.toInt();
        if (index == null) break;
        await _loadChapter(
          index,
          progress: _num(message['progress'])?.toDouble() ?? 0,
          element: _string(message['element']),
        );
        break;
      case 'toggleChrome':
      case 'tapZone':
        widget.callbacks.onToggleChrome?.call();
        break;
      case 'autoScroll':
        _autoScrollRunning = message['running'] == true;
        _autoScrollSpeed = _num(message['speed'])?.toInt() ?? _autoScrollSpeed;
        widget.callbacks.onAutoScroll?.call(
          _autoScrollRunning,
          _autoScrollSpeed,
        );
        break;
      case 'missingImage':
        debugPrint('Folio: image failed to load: ${message['src']}');
        break;
      case 'chapterReady':
        final index = _num(message['chapterIndex'])?.toInt();
        if (_openClock.isRunning) {
          _markOpen('shown');
          _openClock.stop();
          debugPrint(
            'Folio: opened book: ${_openSteps.join(', ')}; '
            '${openTimingDetails(message)}',
          );
        }
        if (index != null) widget.callbacks.onChapterChanged?.call(index);
        break;
    }
  }

  Future<void> _goToProgress(double progress, String? element) async {
    final controller = _controller;
    if (controller == null || !_shellReady) return;
    await controller.evaluateJavascript(
      source:
          'folio.goToProgress(${jsonEncode(progress)}, ${jsonEncode(element)});',
    );
  }

  // ── Public API used by the reader screen and volume buttons ──────────────

  @override
  Future<void> nextPage() async {
    await _controller?.evaluateJavascript(source: 'folio.nextPage();');
  }

  @override
  Future<void> prevPage() async {
    await _controller?.evaluateJavascript(source: 'folio.prevPage();');
  }

  @override
  Future<void> goBack() async {
    await _controller?.evaluateJavascript(source: 'folio.goBack();');
  }

  @override
  Future<void> pushHistory() async {
    await _controller?.evaluateJavascript(source: 'folio.pushHistory();');
  }

  @override
  Future<void> loadChapter(
    int index, {
    double progress = 0,
    String? element,
  }) async {
    await _loadChapter(index, progress: progress, element: element);
  }

  @override
  Future<void> goToProgress(double progress, {String? element}) async {
    await _goToProgress(progress, element);
  }

  @override
  Future<void> toggleAutoScroll() async {
    await _controller?.evaluateJavascript(source: 'folio.toggleAutoScroll();');
  }

  @override
  Future<void> pauseAutoScroll() async {
    await _controller?.evaluateJavascript(source: 'folio.pauseAutoScroll();');
  }

  @override
  Future<void> startAutoScroll() async {
    await _controller?.evaluateJavascript(source: 'folio.startAutoScroll();');
  }

  @override
  Future<void> setAutoScrollSpeed(int speed) async {
    await _controller?.evaluateJavascript(
      source: 'folio.setAutoScrollSpeed($speed);',
    );
  }

  @override
  bool get autoScrollRunning => _autoScrollRunning;
  int get autoScrollSpeed => _autoScrollSpeed;
  @override
  int get currentChapter => _currentChapter;
  double get lastProgress => _lastProgress;

  @override
  Widget build(BuildContext context) {
    _brightness = MediaQuery.of(context).platformBrightness;
    final shell = _shellHtml;
    if (shell == null) {
      return const Center(child: CircularProgressIndicator());
    }
    return InAppWebView(
      key: ValueKey(_webViewGeneration),
      initialData: InAppWebViewInitialData(
        data: shell,
        mimeType: 'text/html',
        encoding: 'utf-8',
        baseUrl: WebUri(Uri.directory(widget.document.rootDir).toString()),
      ),
      initialSettings: readerWebViewSettings(inspectable: kDebugMode),
      onWebViewCreated: (controller) {
        _markOpen('WebView created');
        _controller = controller;
        controller.addJavaScriptHandler(
          handlerName: 'folio',
          callback: (args) {
            // A malformed payload or a closed reader must never surface as an
            // unhandled async error.
            _background(_handleMessage(args));
            return null;
          },
        );
      },
      onLoadStop: (controller, _) => _onLoadStop(controller),
      onRenderProcessGone: (controller, detail) {
        if (!mounted) return;
        // The platform WebView cannot be reused after its renderer dies. Drop
        // the controller and rebuild with a new key; `_onLoadStop` then reloads
        // the chapter at the saved position.
        _shellReady = false;
        _shellLoaded = false;
        _controller = null;
        // A chunked injection may still be awaiting the bridge; invalidate it
        // before resetting the tracker so it cannot mark a dead shell as done.
        _fontInjectionGeneration++;
        _fonts.rendererLost();
        widget.callbacks.onHistoryChanged?.call(false);
        // Invalidate the load that was running when the renderer died; its
        // `finally` must not touch the state of the replacement load.
        _chapterLoadGeneration++;
        _loadingChapter = false;
        _pendingChapter = null;
        _pendingProgress = 0;
        _pendingElement = null;
        _pendingTurn = 0;
        _restoreProgress = _lastProgress;
        _restoreElement = _lastElement;
        _requestedChapter = _currentChapter;
        widget.callbacks.onError?.call(
          detail.didCrash
              ? 'The reader engine crashed. Reloading the chapter…'
              : 'The reader engine was closed. Reloading the chapter…',
        );
        setState(() {
          _webViewGeneration++;
        });
      },
      shouldOverrideUrlLoading: (controller, action) async {
        final allowed = readerAllowsNavigation(shellLoaded: _shellLoaded);
        return allowed
            ? NavigationActionPolicy.ALLOW
            : NavigationActionPolicy.CANCEL;
      },
      onReceivedError: (controller, request, error) {
        // The shell is the only document navigated by the WebView; chapter
        // images report their own failures through JS.
        if (request.isForMainFrame ?? true) {
          widget.callbacks.onError?.call(error.description);
        }
      },
    );
  }
}

/// Runs a background task and logs failures instead of letting them become
/// unhandled async errors.
void _background(Future<void> future) {
  unawaited(
    future.catchError((Object error, StackTrace stack) {
      debugPrint('Folio: background task failed: $error');
    }),
  );
}

/// Formats the shell's `chapterReady` timing for the "opened book" log line:
/// milliseconds since `startChapter` for each install step, the chapter size
/// and its page count.
@visibleForTesting
String openTimingDetails(Map<String, dynamic> message) {
  final timing = message['timing'];
  final steps = timing is Map
      ? timing.entries
            .map((entry) => '${entry.key} ${entry.value} ms')
            .join(', ')
      : 'no timing';
  final length = message['htmlLength'];
  final size = length is num ? '${(length / 1024).round()} KiB' : '? KiB';
  return 'js: $steps; chapter $size, ${message['pages'] ?? '?'} pages';
}
