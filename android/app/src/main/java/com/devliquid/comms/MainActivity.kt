package com.devliquid.comms

import android.Manifest
import android.annotation.SuppressLint
import android.app.AlertDialog
import android.app.NotificationChannel
import android.app.NotificationManager
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.webkit.PermissionRequest
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import android.widget.ProgressBar
import androidx.activity.ComponentActivity
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.content.ContextCompat
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import androidx.lifecycle.lifecycleScope
import androidx.webkit.WebViewAssetLoader
import kotlinx.coroutines.launch

/**
 * The comms client in a WebView. The pages are the same ones the desktop app uses (copied from
 * ../ui at build time) and are served from https://appassets.androidplatform.net, a secure
 * origin, so the microphone and camera work. Hosts are reached directly from the page.
 */
class MainActivity : ComponentActivity() {
    lateinit var web: WebView
    val dictation by lazy { Dictation(this) }
    private var pendingPermission: PermissionRequest? = null
    private var fileCallback: ValueCallback<Array<Uri>>? = null

    private val askMedia = registerForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) { result ->
        val req = pendingPermission ?: return@registerForActivityResult
        pendingPermission = null
        val ok = req.resources.filter { r ->
            when (r) {
                PermissionRequest.RESOURCE_AUDIO_CAPTURE -> result[Manifest.permission.RECORD_AUDIO] == true || has(Manifest.permission.RECORD_AUDIO)
                PermissionRequest.RESOURCE_VIDEO_CAPTURE -> result[Manifest.permission.CAMERA] == true || has(Manifest.permission.CAMERA)
                else -> false
            }
        }
        if (ok.isEmpty()) req.deny() else req.grant(ok.toTypedArray())
    }

    private val pickFiles = registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { res ->
        val data = res.data
        val uris = when {
            res.resultCode != RESULT_OK || data == null -> null
            data.clipData != null -> Array(data.clipData!!.itemCount) { data.clipData!!.getItemAt(it).uri }
            data.data != null -> arrayOf(data.data!!)
            else -> null
        }
        fileCallback?.onReceiveValue(uris)
        fileCallback = null
    }

    private val askNotify = registerForActivityResult(ActivityResultContracts.RequestPermission()) { }

    private fun has(p: String) = ContextCompat.checkSelfPermission(this, p) == PackageManager.PERMISSION_GRANTED

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        instance = this
        createChannels()
        if (Build.VERSION.SDK_INT >= 33 && !has(Manifest.permission.POST_NOTIFICATIONS)) askNotify.launch(Manifest.permission.POST_NOTIFICATIONS)

        val loader = WebViewAssetLoader.Builder().addPathHandler("/ui/", WebViewAssetLoader.AssetsPathHandler(this)).build()
        // Debug builds can be driven from a computer (tests/android.mjs); release builds cannot.
        WebView.setWebContentsDebuggingEnabled(BuildConfig.DEBUG)
        web = WebView(this)
        web.setBackgroundColor(0xFF0D1117.toInt())
        // Android 15 draws apps under the status bar and keyboard: keep the page clear of both.
        // (A WebView ignores its own padding, so it sits in a frame that is padded.)
        val frame = FrameLayout(this).apply { setBackgroundColor(0xFF0D1117.toInt()) }
        frame.addView(web, FrameLayout.LayoutParams(FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT))
        setContentView(frame)
        ViewCompat.setOnApplyWindowInsetsListener(frame) { v, insets ->
            val bars = insets.getInsets(WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout())
            val ime = insets.getInsets(WindowInsetsCompat.Type.ime())
            v.setPadding(bars.left, bars.top, bars.right, maxOf(bars.bottom, ime.bottom))
            WindowInsetsCompat.CONSUMED
        }
        web.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            mediaPlaybackRequiresUserGesture = false
            // Pages come from the https asset origin; hosts on a home network may be plain http.
            mixedContentMode = WebSettings.MIXED_CONTENT_ALWAYS_ALLOW
            allowFileAccess = false
            allowContentAccess = true
            setSupportMultipleWindows(false)
            userAgentString = "$userAgentString comms-android/${BuildConfig.VERSION_NAME}"
        }
        web.addJavascriptInterface(Bridge(this), "CommsAndroid")
        web.webViewClient = object : WebViewClient() {
            override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? =
                loader.shouldInterceptRequest(request.url)

            // Links to other websites open in the phone's browser.
            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
                val url = request.url
                if (url.host == ORIGIN_HOST) return false
                runCatching { startActivity(Intent(Intent.ACTION_VIEW, url)) }
                return true
            }
        }
        web.webChromeClient = object : WebChromeClient() {
            override fun onPermissionRequest(request: PermissionRequest) {
                runOnUiThread {
                    val need = mutableListOf<String>()
                    if (PermissionRequest.RESOURCE_AUDIO_CAPTURE in request.resources && !has(Manifest.permission.RECORD_AUDIO)) need += Manifest.permission.RECORD_AUDIO
                    if (PermissionRequest.RESOURCE_VIDEO_CAPTURE in request.resources && !has(Manifest.permission.CAMERA)) need += Manifest.permission.CAMERA
                    if (need.isEmpty()) {
                        val ok = request.resources.filter { it == PermissionRequest.RESOURCE_AUDIO_CAPTURE || it == PermissionRequest.RESOURCE_VIDEO_CAPTURE }
                        if (ok.isEmpty()) request.deny() else request.grant(ok.toTypedArray())
                    } else {
                        pendingPermission?.deny()
                        pendingPermission = request
                        askMedia.launch(need.toTypedArray())
                    }
                }
            }

            override fun onShowFileChooser(view: WebView, callback: ValueCallback<Array<Uri>>, params: FileChooserParams): Boolean {
                fileCallback?.onReceiveValue(null)
                fileCallback = callback
                val i = Intent(Intent.ACTION_GET_CONTENT).addCategory(Intent.CATEGORY_OPENABLE).setType("*/*")
                    .putExtra(Intent.EXTRA_ALLOW_MULTIPLE, params.mode == FileChooserParams.MODE_OPEN_MULTIPLE)
                return runCatching { pickFiles.launch(Intent.createChooser(i, "Attach files")); true }.getOrElse { fileCallback = null; false }
            }
        }
        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                web.evaluateJavascript("window.commsBack ? window.commsBack() : false") { handled ->
                    if (handled != "true") moveTaskToBack(true)
                }
            }
        })
        if (savedInstanceState != null) web.restoreState(savedInstanceState) else web.loadUrl("https://$ORIGIN_HOST/ui/index.html")
        // the page checks for updates itself (now and every 10 minutes) and shows a small note
        AlertService.start(this)
        openFrom(intent)
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        openFrom(intent)
    }

    /** A tapped alert opens what it is about (a channel, a conversation, Friends). */
    private fun openFrom(intent: Intent?) {
        val tag = intent?.getStringExtra("open") ?: return
        val acc = intent.getStringExtra("account") ?: ""
        intent.removeExtra("open")
        // the page may still be starting: it also asks for this once it is ready (Bridge.takeOpen)
        pendingOpen = org.json.JSONObject().put("tag", tag).put("account", acc).toString()
        web.evaluateJavascript("window.commsOpen && window.commsOpen(${org.json.JSONObject.quote(tag)}, ${org.json.JSONObject.quote(acc)})") { r -> if (r == "true") pendingOpen = null }
    }

    override fun onSaveInstanceState(outState: Bundle) {
        super.onSaveInstanceState(outState)
        web.saveState(outState)
    }

    /** The mini player is showing a video: leaving the app shrinks it to a small window over other apps. */
    @Volatile var pipVideo = false
    override fun onUserLeaveHint() {
        super.onUserLeaveHint()
        if (pipVideo && packageManager.hasSystemFeature(PackageManager.FEATURE_PICTURE_IN_PICTURE)) runCatching {
            enterPictureInPictureMode(android.app.PictureInPictureParams.Builder().setAspectRatio(android.util.Rational(16, 9)).build())
        }
    }
    override fun onPictureInPictureModeChanged(isInPictureInPictureMode: Boolean, newConfig: android.content.res.Configuration) {
        super.onPictureInPictureModeChanged(isInPictureInPictureMode, newConfig)
        web.evaluateJavascript("window.commsPip && window.commsPip($isInPictureInPictureMode)", null)
    }

    override fun onResume() { super.onResume(); foreground = true }
    override fun onPause() { super.onPause(); foreground = false } // the page keeps running: messages and calls go on

    /** Asks for the microphone, then runs [then] if it was allowed. */
    fun withMic(then: () -> Unit) {
        if (has(Manifest.permission.RECORD_AUDIO)) then() else { micThen = then; askMic.launch(Manifest.permission.RECORD_AUDIO) }
    }
    private var micThen: (() -> Unit)? = null
    private val askMic = registerForActivityResult(ActivityResultContracts.RequestPermission()) { ok ->
        val t = micThen; micThen = null
        if (ok) t?.invoke() else dictation.send(org.json.JSONObject().put("error", "comms needs the microphone for voice typing").put("done", true))
    }

    override fun onDestroy() {
        dictation.release()
        if (instance === this) instance = null
        CallService.stop(this)
        web.destroy()
        super.onDestroy()
    }

    private fun createChannels() {
        val nm = getSystemService(NotificationManager::class.java)
        nm.createNotificationChannel(NotificationChannel(CH_MESSAGES, "Messages and mentions", NotificationManager.IMPORTANCE_HIGH))
        nm.createNotificationChannel(NotificationChannel(CH_CALL, "Ongoing call", NotificationManager.IMPORTANCE_LOW))
        nm.createNotificationChannel(NotificationChannel(CH_UPDATE, "Updates", NotificationManager.IMPORTANCE_DEFAULT))
        nm.createNotificationChannel(NotificationChannel(CH_RING, "Calls", NotificationManager.IMPORTANCE_HIGH))
        // the ongoing "ready for messages" note: as quiet and small as Android allows
        nm.createNotificationChannel(NotificationChannel(CH_WAITING, "Waiting for messages (while comms is closed)", NotificationManager.IMPORTANCE_MIN).apply { setShowBadge(false) })
    }

    /** Looks for a newer release; [quiet] skips the "you are up to date" and error messages. */
    /** Asked by the page now and then: a newer version only lights up a small note in comms (no dialog). */
    fun checkUpdatesQuietly() {
        lifecycleScope.launch {
            val r = Updater.check()
            if (r is Updater.Check.Available) web.evaluateJavascript("window.commsUpdate && window.commsUpdate(${org.json.JSONObject.quote(r.release.version)})", null)
        }
    }

    fun checkUpdates(quiet: Boolean) {
        lifecycleScope.launch {
            when (val r = Updater.check()) {
                is Updater.Check.Available -> offerUpdate(r.release)
                is Updater.Check.UpToDate -> if (!quiet) AlertDialog.Builder(this@MainActivity).setMessage("You have the newest version (${BuildConfig.VERSION_NAME}).").setPositiveButton("OK", null).show()
                is Updater.Check.Failed -> if (!quiet) AlertDialog.Builder(this@MainActivity).setMessage(r.message).setPositiveButton("OK", null).show()
            }
        }
    }

    private fun offerUpdate(rel: Updater.Release) {
        AlertDialog.Builder(this)
            .setTitle("comms ${rel.version} is available")
            .setMessage(rel.notes.ifBlank { "A new version is ready." }.take(1500))
            .setPositiveButton("Update") { _, _ -> installUpdate(rel) }
            .setNegativeButton("Later", null)
            .show()
    }

    private fun installUpdate(rel: Updater.Release) {
        if (!Updater.canInstall(this)) {
            AlertDialog.Builder(this)
                .setMessage("Android asks once whether comms may install its own updates. Allow it on the next screen, then come back and update again.")
                .setPositiveButton("Open settings") { _, _ -> Updater.openInstallPermission(this) }
                .setNegativeButton("Cancel", null).show()
            return
        }
        val bar = ProgressBar(this, null, android.R.attr.progressBarStyleHorizontal).apply { max = 100; setPadding(48, 24, 48, 24) }
        val dlg = AlertDialog.Builder(this).setTitle("Downloading comms ${rel.version}").setView(bar).setCancelable(false).show()
        lifecycleScope.launch {
            try {
                Updater.downloadAndInstall(this@MainActivity, rel) { p -> runOnUiThread { bar.progress = (p * 100).toInt() } }
                dlg.dismiss()
            } catch (e: Exception) {
                dlg.dismiss()
                AlertDialog.Builder(this@MainActivity).setMessage(e.message ?: "The update failed. Nothing was changed.").setPositiveButton("OK", null).show()
            }
        }
    }

    companion object {
        const val ORIGIN_HOST = "appassets.androidplatform.net"
        const val CH_MESSAGES = "messages"
        const val CH_CALL = "call"
        const val CH_UPDATE = "update"
        const val CH_WAITING = "waiting"
        const val CH_RING = "ring"
        @Volatile var foreground = false
        @Volatile var instance: MainActivity? = null
        @Volatile var pendingOpen: String? = null
    }
}
