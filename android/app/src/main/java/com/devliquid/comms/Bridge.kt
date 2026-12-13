package com.devliquid.comms

import android.app.DownloadManager
import android.app.Notification
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.ContentValues
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.Environment
import android.provider.MediaStore
import android.util.Base64
import android.webkit.JavascriptInterface
import java.io.File
import java.io.OutputStream
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicInteger

/** What the page can ask of the phone (window.CommsAndroid in app.js). */
class Bridge(private val activity: MainActivity) {
    private val ctx = activity.applicationContext
    private val saves = ConcurrentHashMap<String, Pair<OutputStream, () -> String>>()
    private val nextId = AtomicInteger(1)

    @JavascriptInterface fun version(): String = BuildConfig.VERSION_NAME
    /** The mini player has a video (true) or not: going home then shows it in a small window. */
    @JavascriptInterface fun pipReady(on: Boolean) { activity.pipVideo = on }

    /** A notification for a private message or a mention, only while comms is not on screen. */
    @JavascriptInterface fun notify(title: String, body: String) {
        if (MainActivity.foreground) return
        val open = PendingIntent.getActivity(ctx, 0, Intent(ctx, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP), PendingIntent.FLAG_IMMUTABLE)
        val n = Notification.Builder(ctx, MainActivity.CH_MESSAGES)
            .setSmallIcon(R.drawable.ic_notify).setContentTitle(title).setContentText(body)
            .setStyle(Notification.BigTextStyle().bigText(body)).setAutoCancel(true).setContentIntent(open).build()
        runCatching { ctx.getSystemService(NotificationManager::class.java).notify(nextId.incrementAndGet(), n) }
    }

    /** Alerts while comms is closed (AlertService): on or off, and the accounts to wait for. */
    @JavascriptInterface fun alertsSet(on: Boolean, accountsJson: String) = AlertService.set(ctx, on, accountsJson)
    @JavascriptInterface fun alertsOn(): Boolean = AlertService.enabled(ctx)
    /** Whether Android lets comms use the network while the phone sleeps (needed for alerts on time). */
    @JavascriptInterface fun batteryFree(): Boolean = ctx.getSystemService(android.os.PowerManager::class.java).isIgnoringBatteryOptimizations(ctx.packageName)
    @JavascriptInterface fun askBattery() = activity.runOnUiThread {
        runCatching { activity.startActivity(Intent(android.provider.Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, Uri.parse("package:" + ctx.packageName))) }
            .onFailure { runCatching { activity.startActivity(Intent(android.provider.Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS)) } }
    }
    /** The page is ready: what a tapped alert asked to open, as {"tag","account"}, or "". */
    @JavascriptInterface fun takeOpen(): String { val js = MainActivity.pendingOpen ?: ""; MainActivity.pendingOpen = null; return js }

    /** Keeps the microphone and connection alive while a call runs with the screen off. */
    @JavascriptInterface fun callStarted(label: String) = CallService.start(ctx, label)
    @JavascriptInterface fun callEnded() = CallService.stop(ctx)

    @JavascriptInterface fun checkUpdates() = activity.runOnUiThread { activity.checkUpdates(quiet = false) }
    @JavascriptInterface fun checkUpdatesQuietly() = activity.runOnUiThread { activity.checkUpdatesQuietly() }

    /** Voice typing with the phone's speech service; words come back through window.commsDictation. */
    @JavascriptInterface fun canDictate(): Boolean = android.speech.SpeechRecognizer.isRecognitionAvailable(ctx)
    @JavascriptInterface fun dictateStart(lang: String) = activity.runOnUiThread { activity.dictation.start(lang) }
    @JavascriptInterface fun dictateStop() = activity.runOnUiThread { activity.dictation.stop() }

    /** A plain (not encrypted) file: the phone's download manager fetches it into Downloads. */
    @JavascriptInterface fun download(url: String, name: String, mime: String) {
        val req = DownloadManager.Request(Uri.parse(url))
            .setTitle(name)
            .setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED)
            .setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, safe(name))
        if (mime.isNotBlank()) req.setMimeType(mime)
        ctx.getSystemService(DownloadManager::class.java).enqueue(req)
    }

    /** A decrypted file, written to Downloads in parts (base64) by the page. Returns an id. */
    @JavascriptInterface fun saveStart(name: String, mime: String): String {
        val id = nextId.incrementAndGet().toString()
        val file = safe(name)
        if (Build.VERSION.SDK_INT >= 29) {
            val values = ContentValues().apply {
                put(MediaStore.Downloads.DISPLAY_NAME, file)
                put(MediaStore.Downloads.MIME_TYPE, mime.ifBlank { "application/octet-stream" })
                put(MediaStore.Downloads.IS_PENDING, 1)
            }
            val uri = ctx.contentResolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values) ?: return ""
            val out = ctx.contentResolver.openOutputStream(uri) ?: return ""
            saves[id] = out to {
                ctx.contentResolver.update(uri, ContentValues().apply { put(MediaStore.Downloads.IS_PENDING, 0) }, null, null)
                "Downloads/$file"
            }
        } else {
            val dir = ctx.getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS) ?: return ""
            val f = File(dir, file)
            saves[id] = f.outputStream() to { f.absolutePath }
        }
        return id
    }

    @JavascriptInterface fun saveChunk(id: String, b64: String) {
        saves[id]?.first?.write(Base64.decode(b64, Base64.DEFAULT))
    }

    @JavascriptInterface fun saveEnd(id: String): String {
        val (out, finish) = saves.remove(id) ?: return ""
        return runCatching { out.close(); finish() }.getOrDefault("")
    }

    private fun safe(name: String) = name.replace(Regex("[\\\\/:*?\"<>|\\p{Cntrl}]"), "_").take(120).ifBlank { "file" }
}
