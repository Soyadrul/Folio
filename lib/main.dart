// Copyright (C) 2026 Soyadrul
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// This program is distributed in the hope that it will be useful,
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the
// GNU General Public License for more details.
//
// You should have received a copy of the GNU General Public License
// along with this program. If not, see <https://www.gnu.org/licenses/>.

import 'dart:async';
import 'dart:io';

import 'package:flutter/services.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:google_fonts/google_fonts.dart';
import 'package:material_ui/material_ui.dart';
import 'package:path/path.dart' as p;
import 'package:path_provider/path_provider.dart';

import 'epub/epub_metadata.dart';
import 'library/cache_maintenance.dart';
import 'library/cache_service.dart';
import 'models/book.dart';
import 'providers/settings_provider.dart';
import 'reader/reading_position.dart';
import 'screens/home_screen.dart';
import 'screens/reader_screen.dart';
import 'utils/error_reporting.dart';
import 'utils/open_file_service.dart';
import 'utils/theme_utils.dart';

void main() async {
  WidgetsFlutterBinding.ensureInitialized();
  // Release builds have no console, so install handlers that write to the
  // platform log before anything else can fail.
  installErrorReporting();

  // The app is offline-first: every font it uses ships in assets. A missing
  // asset is a build error the tests catch, not a reason to call Google.
  GoogleFonts.config.allowRuntimeFetching = false;

  // Allow portrait and landscape. The reader reflows when the device rotates.
  await SystemChrome.setPreferredOrientations([
    DeviceOrientation.portraitUp,
    DeviceOrientation.portraitDown,
    DeviceOrientation.landscapeLeft,
    DeviceOrientation.landscapeRight,
  ]);

  // Load the saved settings before the first frame. Building the notifier with
  // the value also closes the race where a late disk read overwrote an edit.
  final settings = await loadSettings();

  runApp(
    ProviderScope(
      overrides: [
        settingsNotifierProvider.overrideWith(
          () => SettingsNotifier(initial: settings),
        ),
      ],
      child: const FolioApp(),
    ),
  );
}

/// Root [MaterialApp] for the Folio ebook reader.
class FolioApp extends StatefulWidget {
  const FolioApp({super.key, this.openFiles});

  /// Injectable for tests; production uses the Android intent channel.
  final OpenFileService? openFiles;

  @override
  State<FolioApp> createState() => _FolioAppState();
}

class _FolioAppState extends State<FolioApp> with WidgetsBindingObserver {
  final _navigatorKey = GlobalKey<NavigatorState>();
  final _messengerKey = GlobalKey<ScaffoldMessengerState>();
  late final OpenFileService _openFiles;
  final _pendingOpenFiles = <String>[];
  StreamSubscription<String>? _openSubscription;
  StreamSubscription<String>? _openFailureSubscription;
  bool _ready = false;

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
    _openFiles = widget.openFiles ?? OpenFileService();
    _openSubscription = _openFiles.files.listen(_handleOpenFile);
    _openFailureSubscription = _openFiles.failures.listen((message) {
      _messengerKey.currentState?.showSnackBar(
        SnackBar(content: Text(message)),
      );
    });
    // Start the channel after the first frame so a pending file has a
    // navigator to open into.
    WidgetsBinding.instance.addPostFrameCallback((_) async {
      if (!mounted) return;
      _ready = true;
      // Old copies of files opened from other apps are never reused; drop them
      // so the cache cannot grow without bound. This runs before the intent
      // channel starts: Android only begins copying after `ready`, so pruning
      // here can never delete a `.part` file that is still being written.
      await _pruneCaches();
      if (!mounted) return;
      _openFiles.start();
      if (_pendingOpenFiles.isNotEmpty) {
        final pending = List<String>.from(_pendingOpenFiles);
        _pendingOpenFiles.clear();
        for (final path in pending) {
          _handleOpenFile(path);
        }
      }
    });
  }

  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
    _openSubscription?.cancel();
    _openFailureSubscription?.cancel();
    _openFiles.dispose();
    super.dispose();
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    // Settings changed from the home screen are saved on a 250 ms debounce.
    // Android pauses the activity before the process can be killed, so write
    // any pending change now instead of losing it.
    if (state == AppLifecycleState.paused ||
        state == AppLifecycleState.hidden ||
        state == AppLifecycleState.detached) {
      unawaited(_flushSettings());
    }
  }

  Future<void> _flushSettings() async {
    if (!mounted) return;
    try {
      final container = ProviderScope.containerOf(context, listen: false);
      await container.read(settingsNotifierProvider.notifier).flush();
    } catch (error) {
      debugPrint('Folio: could not flush settings: $error');
    }
  }

  Future<void> _pruneCaches() async {
    try {
      final cache = await getTemporaryDirectory();
      await pruneIncomingFiles(
        cache,
        onRemoved: (path) => const ReadingPositionStore().remove(path),
      );
      await CacheService().prune();
    } catch (error) {
      debugPrint('Folio: could not prune the cache: $error');
    }
  }

  Future<void> _handleOpenFile(String path) async {
    final navigator = _navigatorKey.currentState;
    if (!_ready || navigator == null) {
      _pendingOpenFiles.add(path);
      return;
    }
    if (!File(path).existsSync()) {
      _messengerKey.currentState?.showSnackBar(
        SnackBar(
          content: Text(
            'This file is no longer available: ${p.basename(path)}',
          ),
        ),
      );
      return;
    }

    String title;
    String author;
    try {
      final metadata = await readEpubMetadata(path);
      title = metadata.title;
      author = metadata.author;
    } catch (_) {
      title = p.basenameWithoutExtension(path);
      author = 'Unknown Author';
    }
    if (!mounted) return;

    final book = Book(path: path, title: title, author: author);
    navigator.push(MaterialPageRoute(builder: (_) => ReaderScreen(book: book)));
  }

  @override
  Widget build(BuildContext context) {
    return MaterialApp(
      navigatorKey: _navigatorKey,
      scaffoldMessengerKey: _messengerKey,
      title: 'Folio',
      debugShowCheckedModeBanner: false,
      theme: buildLightTheme(),
      darkTheme: buildDarkTheme(),
      // Follow the system's light/dark preference on the home screen.
      themeMode: ThemeMode.system,
      home: const HomeScreen(),
    );
  }
}
