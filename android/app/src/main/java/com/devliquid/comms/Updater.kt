package com.devliquid.comms

import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.PackageInstaller
import android.net.Uri
import android.os.Build
import android.provider.Settings
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import org.json.JSONObject
import java.io.File
import java.net.HttpURLConnection
import java.net.URL
import java.security.MessageDigest

/**
 * Self-updater. New versions are published as GitHub releases on devliquid/comms-releases with
 * two files: comms-android.apk and comms-android.apk.sha256. The app downloads the APK,
 * checks its SHA-256, and hands it to Android's package installer. Android keeps the installed app
 * if anything fails, and only accepts an APK signed with the same release key.
 */
object Updater {
    const val REPO = "devliquid/comms-releases"
    private const val LATEST = "https://api.github.com/repos/$REPO/releases/latest"
    const val RELEASES_PAGE = "https://github.com/$REPO/releases/latest"

    data class Release(val version: String, val notes: String, val apkUrl: String, val shaUrl: String, val size: Long)

    sealed class Check {
        data class Available(val release: Release) : Check()
        data object UpToDate : Check()
        data class Failed(val message: String) : Check()
    }

    suspend fun check(): Check = withContext(Dispatchers.IO) {
        try {
            val c = URL(LATEST).openConnection() as HttpURLConnection
            c.connectTimeout = 15_000; c.readTimeout = 20_000
            c.setRequestProperty("Accept", "application/vnd.github+json")
            c.setRequestProperty("User-Agent", "comms-Android")
            val code = c.responseCode
            if (code == 404) return@withContext Check.UpToDate // no release published yet
            if (code != 200) return@withContext Check.Failed("GitHub answered with error $code.")
            val json = JSONObject(c.inputStream.bufferedReader().use { it.readText() })
            val version = json.optString("tag_name").removePrefix("v")
            val assets = json.optJSONArray("assets")
            var apk: JSONObject? = null; var sha: JSONObject? = null
            if (assets != null) for (i in 0 until assets.length()) {
                val a = assets.getJSONObject(i); val n = a.optString("name")
                if (n.endsWith(".apk")) apk = a
                if (n.endsWith(".apk.sha256")) sha = a
            }
            if (apk == null || sha == null || !newer(version, BuildConfig.VERSION_NAME)) return@withContext Check.UpToDate
            Check.Available(Release(version, json.optString("body"), apk.getString("browser_download_url"), sha.getString("browser_download_url"), apk.optLong("size")))
        } catch (e: Exception) {
            Check.Failed("Could not reach GitHub (${e.javaClass.simpleName}).")
        }
    }

    /** True when version [a] is newer than [b] (dotted numbers). */
    fun newer(a: String, b: String): Boolean {
        val x = a.split('.', '-').map { it.toIntOrNull() ?: 0 }
        val y = b.split('.', '-').map { it.toIntOrNull() ?: 0 }
        for (i in 0 until maxOf(x.size, y.size)) {
            val d = x.getOrElse(i) { 0 } - y.getOrElse(i) { 0 }
            if (d != 0) return d > 0
        }
        return false
    }

    /** Android asks once per app before it may install updates. */
    fun canInstall(context: Context) = context.packageManager.canRequestPackageInstalls()

    fun openInstallPermission(context: Context) {
        context.startActivity(Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:${context.packageName}")).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
    }

    /** Downloads, verifies and starts installing. [progress] gets 0..1. Throws with a readable message. */
    suspend fun downloadAndInstall(context: Context, r: Release, progress: (Float) -> Unit) = withContext(Dispatchers.IO) {
        val dir = File(context.cacheDir, "update").apply { deleteRecursively(); mkdirs() }
        val apk = File(dir, "comms-${r.version}.apk")
        val expected = download(r.shaUrl).trim().split(Regex("\\s+")).first().lowercase()
        if (!expected.matches(Regex("^[0-9a-f]{64}$"))) throw IllegalStateException("The update's checksum file is not valid.")

        val c = URL(r.apkUrl).openConnection() as HttpURLConnection
        c.connectTimeout = 15_000; c.readTimeout = 60_000
        c.setRequestProperty("User-Agent", "comms-Android")
        val total = c.contentLengthLong.takeIf { it > 0 } ?: r.size
        val md = MessageDigest.getInstance("SHA-256")
        c.inputStream.use { input ->
            apk.outputStream().use { out ->
                val buf = ByteArray(64 * 1024); var done = 0L
                while (true) {
                    val n = input.read(buf); if (n < 0) break
                    out.write(buf, 0, n); md.update(buf, 0, n); done += n
                    if (total > 0) progress((done.toFloat() / total).coerceIn(0f, 1f))
                }
            }
        }
        val actual = md.digest().joinToString("") { "%02x".format(it) }
        if (actual != expected) { apk.delete(); throw IllegalStateException("The download was damaged (checksum mismatch). Nothing was changed.") }

        val installer = context.packageManager.packageInstaller
        val params = PackageInstaller.SessionParams(PackageInstaller.SessionParams.MODE_FULL_INSTALL).apply {
            setAppPackageName(context.packageName)
            if (Build.VERSION.SDK_INT >= 31) setRequireUserAction(PackageInstaller.SessionParams.USER_ACTION_NOT_REQUIRED)
        }
        val id = installer.createSession(params)
        installer.openSession(id).use { s ->
            s.openWrite("base.apk", 0, apk.length()).use { out -> apk.inputStream().use { it.copyTo(out) }; s.fsync(out) }
            val intent = Intent(context, InstallReceiver::class.java)
            val pi = PendingIntent.getBroadcast(context, id, intent, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_MUTABLE)
            s.commit(pi.intentSender)
        }
    }

    private fun download(url: String): String {
        val c = URL(url).openConnection() as HttpURLConnection
        c.connectTimeout = 15_000; c.readTimeout = 20_000
        c.setRequestProperty("User-Agent", "comms-Android")
        return c.inputStream.bufferedReader().use { it.readText() }
    }
}

/** Gets the installer's answer; shows Android's confirm screen when it needs the user. */
class InstallReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        when (intent.getIntExtra(PackageInstaller.EXTRA_STATUS, PackageInstaller.STATUS_FAILURE)) {
            PackageInstaller.STATUS_PENDING_USER_ACTION -> {
                @Suppress("DEPRECATION")
                val confirm = if (Build.VERSION.SDK_INT >= 33) intent.getParcelableExtra(Intent.EXTRA_INTENT, Intent::class.java)
                else intent.getParcelableExtra(Intent.EXTRA_INTENT)
                confirm?.let { context.startActivity(it.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)) }
            }
            PackageInstaller.STATUS_SUCCESS -> Unit // Android restarts the app on the new version.
            else -> UpdateState.failed(intent.getStringExtra(PackageInstaller.EXTRA_STATUS_MESSAGE) ?: "The update was not installed.")
        }
    }
}

/** Lets the installer's failure reach the screen. */
object UpdateState {
    val error = kotlinx.coroutines.flow.MutableStateFlow<String?>(null)
    fun failed(msg: String) { error.value = msg }
}
