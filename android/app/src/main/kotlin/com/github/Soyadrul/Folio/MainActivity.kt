package com.github.Soyadrul.Folio

import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.provider.DocumentsContract
import android.provider.OpenableColumns
import android.view.KeyEvent
import android.view.WindowManager
import io.flutter.embedding.android.FlutterActivity
import io.flutter.embedding.engine.FlutterEngine
import io.flutter.plugin.common.MethodChannel
import java.io.File
import java.security.MessageDigest

/**
 * Forwards the hardware volume keys to Flutter while a book is open and
 * delivers EPUB files opened from other apps.
 *
 * Flutter enables the volume keys through the `folio/volume` channel. When
 * disabled the keys fall through to Android, so the system volume slider works
 * normally in the library and in Settings.
 *
 * Files arrive through `folio/intents`: the activity copies `content://` URIs
 * into its cache and hands Dart a normal file path. Before Dart is ready the
 * paths are queued and returned by the `ready` call, so an intent that starts
 * the app is not lost.
 */
class MainActivity : FlutterActivity() {
    private var volumeChannel: MethodChannel? = null
    private var intentChannel: MethodChannel? = null
    private var volumeKeysEnabled = false
    private var lastVolumeEventAt = 0L
    private var initialUriString: String? = null
    private var dartReady = false
    private val pendingFiles = ArrayDeque<String>()
    private val pendingFailures = ArrayDeque<String>()
    private val pendingUris = ArrayDeque<String>()

    override fun onCreate(savedInstanceState: Bundle?) {
        // The launch intent must be captured before super.onCreate(), because
        // configureFlutterEngine() runs inside it and Dart may ask for the
        // pending file very soon afterwards.
        //
        // Android re-delivers the original VIEW intent when the activity is
        // recreated (process death, "return from Recents"). That book was
        // already opened once; replaying it would push it on top of the library
        // every time. A savedInstanceState means a recreation, and the history
        // flag marks a launch that comes from the task's back stack.
        val launchedFromHistory =
            intent?.flags?.and(Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY) != 0
        initialUriString = if (savedInstanceState == null && !launchedFromHistory) {
            intent?.dataString
        } else {
            null
        }
        super.onCreate(savedInstanceState)
    }

    override fun configureFlutterEngine(flutterEngine: FlutterEngine) {
        super.configureFlutterEngine(flutterEngine)
        volumeChannel = MethodChannel(
            flutterEngine.dartExecutor.binaryMessenger,
            "folio/volume",
        ).also { channel ->
            channel.setMethodCallHandler { call, result ->
                when (call.method) {
                    "setEnabled" -> {
                        volumeKeysEnabled = call.arguments as? Boolean ?: false
                        result.success(null)
                    }
                    "isEnabled" -> result.success(volumeKeysEnabled)
                    else -> result.notImplemented()
                }
            }
        }
        MethodChannel(
            flutterEngine.dartExecutor.binaryMessenger,
            "folio/screen",
        ).setMethodCallHandler { call, result ->
            when (call.method) {
                "setKeepScreenOn" -> {
                    val enabled = call.arguments as? Boolean ?: false
                    if (enabled) {
                        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
                    } else {
                        window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
                    }
                    result.success(null)
                }
                "sdkInt" -> result.success(Build.VERSION.SDK_INT)
                else -> result.notImplemented()
            }
        }
        intentChannel = MethodChannel(
            flutterEngine.dartExecutor.binaryMessenger,
            "folio/intents",
        ).also { channel ->
            channel.setMethodCallHandler { call, result ->
                when (call.method) {
                    "ready" -> {
                        dartReady = true
                        val files = pendingFiles.toList()
                        pendingFiles.clear()
                        result.success(files)
                        while (pendingFailures.isNotEmpty()) {
                            channel.invokeMethod("openFileFailed", pendingFailures.removeFirst())
                        }
                        initialUriString?.let { uri ->
                            initialUriString = null
                            processUri(uri)
                        }
                        while (pendingUris.isNotEmpty()) {
                            processUri(pendingUris.removeFirst())
                        }
                    }
                    else -> result.notImplemented()
                }
            }
        }
        // Only interrupted `.part` copies are removed here; nothing is copied
        // before Dart calls `ready`, so none of them can still be in progress.
        // Expired copies are left to Dart's `pruneIncomingFiles`, which also
        // deletes the reading positions saved under their paths. Deleting
        // them here first meant those positions were never cleaned up.
        Thread {
            val incoming = File(cacheDir, "incoming")
            val entries = incoming.listFiles() ?: return@Thread
            for (entry in entries) {
                if (entry.isFile && entry.name.endsWith(".part")) entry.delete()
            }
        }.start()
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        val uri = intent.dataString ?: return
        if (dartReady) processUri(uri) else pendingUris.addLast(uri)
    }

    /** Materialises [uriString] off the main thread, then hands it to Dart. */
    private fun processUri(uriString: String) {
        val uri = Uri.parse(uriString)
        Thread {
            val path = try {
                materialize(uri)
            } catch (_: Exception) {
                null
            }
            runOnUiThread {
                if (path == null) {
                    val message = "Could not open this file."
                    if (dartReady) {
                        intentChannel?.invokeMethod("openFileFailed", message)
                    } else {
                        pendingFailures.addLast(message)
                    }
                    return@runOnUiThread
                }
                if (dartReady) {
                    intentChannel?.invokeMethod("openFile", path)
                } else {
                    pendingFiles.addLast(path)
                }
            }
        }.start()
    }

    private fun materialize(uri: Uri): String? {
        return when (uri.scheme?.lowercase()) {
            "file" -> uri.path?.takeIf { File(it).isFile }
            "content" -> copyToCache(uri)
            else -> null
        }
    }

    /**
     * Copies a `content://` EPUB into the cache under a name derived from the
     * URI, so opening the same book twice also reuses the same path (and the
     * reading position stored for it). A stale `.part` file from a killed
     * process is never mistaken for a finished copy.
     */
    private fun copyToCache(uri: Uri): String? {
        val name = displayName(uri) ?: "book.epub"
        val safeName = name
            .replace(Regex("[^A-Za-z0-9._-]"), "_")
            .ifBlank { "book.epub" }
        val fileName = if (safeName.lowercase().endsWith(".epub")) {
            safeName
        } else {
            "$safeName.epub"
        }
        val dir = File(cacheDir, "incoming")
        if (!dir.exists() && !dir.mkdirs()) return null

        val digest = MessageDigest.getInstance("SHA-256")
            .digest(uri.toString().toByteArray())
            .joinToString("") { "%02x".format(it) }
            .take(16)
        val target = File(dir, "$digest-$fileName")
        val size = sourceSize(uri)
        val modified = sourceModified(uri)
        if (target.isFile && target.length() > 0 && isCurrent(target, size, modified)) {
            // Opening the book counts as a use: the 7-day prune must not
            // remove a copy the user reads every day.
            target.setLastModified(System.currentTimeMillis())
            return target.absolutePath
        }

        val partial = File(dir, "$digest-$fileName.part")
        try {
            val input = contentResolver.openInputStream(uri) ?: return null
            input.use { source ->
                partial.outputStream().use { sink -> source.copyTo(sink) }
            }
            if (partial.length() == 0L) {
                return null
            }
            // A file manager can report any document as application/octet-stream.
            // EPUB is a ZIP, so reject obvious non-books before they reach Dart.
            if (!looksLikeZip(partial)) {
                return null
            }
            // A provider may reuse the URI for changed content, so a stale target
            // can exist. Some filesystems refuse to rename onto it.
            target.delete()
            if (!partial.renameTo(target)) {
                return null
            }
            return target.absolutePath
        } finally {
            if (partial.exists()) partial.delete()
        }
    }

    /** EPUB is a ZIP container; every valid book starts with the `PK` magic. */
    private fun looksLikeZip(file: File): Boolean {
        return try {
            file.inputStream().use { input ->
                val header = ByteArray(4)
                val read = input.read(header)
                read >= 2 &&
                    header[0] == 'P'.code.toByte() &&
                    header[1] == 'K'.code.toByte()
            }
        } catch (_: Exception) {
            false
        }
    }

    /** Declared size of [uri], or null when the provider does not report one. */
    private fun sourceSize(uri: Uri): Long? {
        return try {
            contentResolver.query(
                uri,
                arrayOf(OpenableColumns.SIZE),
                null,
                null,
                null,
            )?.use { cursor ->
                if (!cursor.moveToFirst()) return null
                val index = cursor.getColumnIndex(OpenableColumns.SIZE)
                if (index < 0 || cursor.isNull(index)) null else cursor.getLong(index)
            }
        } catch (_: Exception) {
            null
        }
    }

    /** Last-modified time reported by a documents provider, when available. */
    private fun sourceModified(uri: Uri): Long? {
        return try {
            // DocumentsContract exposes the mtime as a query column, not as a
            // helper method. Providers that do not include it yield null, and
            // isCurrent() then falls back to comparing sizes.
            val column = DocumentsContract.Document.COLUMN_LAST_MODIFIED
            contentResolver.query(uri, arrayOf(column), null, null, null)
                ?.use { cursor ->
                    if (!cursor.moveToFirst()) return null
                    val index = cursor.getColumnIndex(column)
                    if (index < 0 || cursor.isNull(index)) {
                        null
                    } else {
                        cursor.getLong(index)
                    }
                }
        } catch (_: Exception) {
            null
        }
    }

    /**
     * True when [target] still matches the source. Unknown values are treated
     * as matching, so providers that report neither size nor mtime keep the
     * old reuse behaviour instead of copying the book on every open.
     */
    private fun isCurrent(target: File, size: Long?, modified: Long?): Boolean {
        if (size != null && size >= 0 && target.length() != size) return false
        // `target`'s mtime is the last time it was opened. A source changed
        // after that is stale; one changed before it is already included.
        if (modified != null && modified > target.lastModified()) return false
        return true
    }

    private fun displayName(uri: Uri): String? {
        return try {
            contentResolver.query(
                uri,
                arrayOf(OpenableColumns.DISPLAY_NAME),
                null,
                null,
                null,
            )?.use { cursor ->
                if (cursor.moveToFirst()) {
                    val index = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME)
                    if (index >= 0) cursor.getString(index) else null
                } else {
                    null
                }
            }
        } catch (_: Exception) {
            null
        }
    }

    private fun isVolumeKey(keyCode: Int): Boolean =
        keyCode == KeyEvent.KEYCODE_VOLUME_UP || keyCode == KeyEvent.KEYCODE_VOLUME_DOWN

    private fun forwardVolumeKey(keyCode: Int): Boolean {
        // Holding a key repeats onKeyDown many times. Consume the repeats but
        // only forward the first event, with a small guard between presses.
        val now = System.currentTimeMillis()
        if (now - lastVolumeEventAt < 150L) return true
        lastVolumeEventAt = now
        val direction = if (keyCode == KeyEvent.KEYCODE_VOLUME_UP) "volumeUp" else "volumeDown"
        volumeChannel?.invokeMethod(direction, null)
        return true
    }

    override fun onKeyDown(keyCode: Int, event: KeyEvent): Boolean {
        if (volumeKeysEnabled && isVolumeKey(keyCode)) {
            if (event.repeatCount > 0) return true
            return forwardVolumeKey(keyCode)
        }
        return super.onKeyDown(keyCode, event)
    }

    override fun onKeyUp(keyCode: Int, event: KeyEvent): Boolean {
        if (volumeKeysEnabled && isVolumeKey(keyCode)) {
            return true
        }
        return super.onKeyUp(keyCode, event)
    }
}
