package com.devliquid.comms

import android.app.Notification
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import org.json.JSONArray
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicInteger

/**
 * Alerts while comms is closed, without Google's push service: for each signed-in account a thread
 * waits at the host (GET /api/alerts, a long poll of up to 50 s) and shows a notification for each
 * mention, reply, private message, call or friend request. Android requires a small ongoing
 * notification while this runs; its channel is set to the lowest importance so it stays out of
 * the way. The page turns it on and off and hands over the accounts (Bridge.alertsSet).
 */
class AlertService : Service() {
    private val threads = ConcurrentHashMap<String, Thread>()
    @Volatile private var running = true

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        val open = PendingIntent.getActivity(this, 2, Intent(this, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP), PendingIntent.FLAG_IMMUTABLE)
        val n = Notification.Builder(this, MainActivity.CH_WAITING)
            .setSmallIcon(R.drawable.ic_notify)
            .setContentTitle("Ready for messages")
            .setContentText("comms tells you about mentions and private messages while it's closed")
            .setOngoing(true)
            .setContentIntent(open)
            .build()
        if (Build.VERSION.SDK_INT >= 34) startForeground(8, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_REMOTE_MESSAGING) else startForeground(8, n)
        running = true
        sync()
        return START_STICKY
    }

    /** Starts a waiting thread for each account that has none, and stops the ones no longer listed. */
    private fun sync() {
        val accounts = accounts(this)
        val keys = accounts.map { key(it) }.toSet()
        for ((k, t) in threads) if (k !in keys) { threads.remove(k); t.interrupt() }
        for (a in accounts) {
            val k = key(a)
            if (threads[k]?.isAlive == true) continue
            val t = Thread({ loop(a, k) }, "comms-alerts").apply { isDaemon = true }
            threads[k] = t
            t.start()
        }
        if (accounts.isEmpty()) stopSelf()
    }

    private fun loop(a: JSONObject, k: String) {
        val prefs = getSharedPreferences(PREFS, MODE_PRIVATE)
        var backoff = 5_000L
        while (running && threads[k] === Thread.currentThread()) {
            try {
                val last = prefs.getLong("last:$k", -1)
                val url = URL(a.getString("url").trimEnd('/') + "/api/alerts" + if (last >= 0) "?after=$last&wait=50" else "")
                val c = url.openConnection() as HttpURLConnection
                c.connectTimeout = 15_000
                c.readTimeout = 75_000
                c.setRequestProperty("Authorization", "Bearer " + a.getString("token"))
                val code = c.responseCode
                if (code == 401) { // signed out on the host
                    threads.remove(k)
                    return
                }
                if (code != 200) throw java.io.IOException("host answered $code")
                val v = JSONObject(c.inputStream.bufferedReader().use { it.readText() })
                val list = v.getJSONArray("alerts")
                // while comms is on screen the page shows everything itself
                if (!MainActivity.foreground && last >= 0) for (i in 0 until list.length()) show(a, list.getJSONObject(i))
                prefs.edit().putLong("last:$k", v.getLong("last")).apply()
                backoff = 5_000L
            } catch (e: InterruptedException) {
                return
            } catch (e: Exception) {
                try { Thread.sleep(backoff) } catch (e: InterruptedException) { return }
                backoff = (backoff * 2).coerceAtMost(120_000L)
            }
        }
    }

    private fun show(a: JSONObject, al: JSONObject) {
        val tag = al.optString("tag")
        val open = PendingIntent.getActivity(
            this, ids.incrementAndGet(),
            Intent(this, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP).putExtra("open", tag).putExtra("account", a.optString("url")),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )
        val channel = if (tag.startsWith("call:")) MainActivity.CH_RING else MainActivity.CH_MESSAGES
        val n = Notification.Builder(this, channel)
            .setSmallIcon(R.drawable.ic_notify)
            .setContentTitle(al.optString("title"))
            .setContentText(al.optString("body"))
            .setStyle(Notification.BigTextStyle().bigText(al.optString("body")))
            .setWhen(al.optLong("created", System.currentTimeMillis()))
            .setShowWhen(true)
            .setAutoCancel(true)
            .setContentIntent(open)
            .apply { if (Build.VERSION.SDK_INT >= 26) setGroup(a.optString("url")) }
            .build()
        runCatching { getSystemService(NotificationManager::class.java).notify(ids.incrementAndGet(), n) }
    }

    override fun onDestroy() {
        running = false
        for (t in threads.values) t.interrupt()
        threads.clear()
        super.onDestroy()
    }

    /** Starts the service again after the phone restarts or comms is updated. */
    class Boot : BroadcastReceiver() {
        override fun onReceive(ctx: Context, intent: Intent) {
            if (intent.action == Intent.ACTION_BOOT_COMPLETED || intent.action == Intent.ACTION_MY_PACKAGE_REPLACED) start(ctx)
        }
    }

    companion object {
        const val PREFS = "alerts"
        private val ids = AtomicInteger(1000)
        private fun key(a: JSONObject) = a.optString("url") + "|" + a.optString("token").take(12)

        fun enabled(ctx: Context) = ctx.getSharedPreferences(PREFS, MODE_PRIVATE).getBoolean("on", false)

        fun accounts(ctx: Context): List<JSONObject> {
            val raw = ctx.getSharedPreferences(PREFS, MODE_PRIVATE).getString("accounts", "[]") ?: "[]"
            val arr = runCatching { JSONArray(raw) }.getOrDefault(JSONArray())
            return (0 until arr.length()).map { arr.getJSONObject(it) }.filter { it.optString("url").startsWith("http") && it.optString("token").isNotBlank() }
        }

        /** Saves the setting and the accounts (url and token of each), then starts or stops. */
        fun set(ctx: Context, on: Boolean, accountsJson: String) {
            ctx.getSharedPreferences(PREFS, MODE_PRIVATE).edit().putBoolean("on", on).putString("accounts", accountsJson).apply()
            if (on) start(ctx) else ctx.stopService(Intent(ctx, AlertService::class.java))
        }

        fun start(ctx: Context) {
            if (!enabled(ctx) || accounts(ctx).isEmpty()) return
            runCatching { ctx.startForegroundService(Intent(ctx, AlertService::class.java)) }
        }
    }
}
