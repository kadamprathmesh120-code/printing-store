package `in`.kadamxerox.cash

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.media.AudioAttributes
import android.media.MediaPlayer
import android.media.RingtoneManager
import android.os.Build
import android.os.IBinder
import androidx.core.app.NotificationCompat
import org.json.JSONArray
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.Executors
import java.util.concurrent.ScheduledExecutorService
import java.util.concurrent.TimeUnit

class CashAlertService : Service() {

    companion object {
        const val PREFS = "kadam_cash_prefs"
        const val KEY_TOKEN = "cash_token"
        const val KEY_SOUND = "sound_on"
        private const val CH_SERVICE = "cash_service_channel"
        private const val CH_ALERT = "cash_order_alert_channel"
        private const val ALERTS_URL = "https://kadamxerox.co.in/api/cash/alerts"
    }

    private var scheduler: ScheduledExecutorService? = null
    private val audioExec = Executors.newSingleThreadExecutor()
    private var isFirstPoll = true

    override fun onCreate() {
        super.onCreate()
        createNotificationChannels()
        startForeground(1001, buildOngoingNotification())
        startPolling()
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        return START_STICKY
    }

    override fun onDestroy() {
        scheduler?.shutdownNow()
        audioExec.shutdownNow()
        super.onDestroy()
    }

    override fun onBind(intent: Intent?): IBinder? = null

    private fun createNotificationChannels() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val nm = getSystemService(NotificationManager::class.java) ?: return
            val bgCh = NotificationChannel(
                CH_SERVICE,
                "Cash Counter Listener",
                NotificationManager.IMPORTANCE_LOW
            ).apply {
                setShowBadge(false)
            }
            val alertCh = NotificationChannel(
                CH_ALERT,
                "Print & Cash Alerts",
                NotificationManager.IMPORTANCE_HIGH
            ).apply {
                enableVibration(true)
            }
            nm.createNotificationChannel(bgCh)
            nm.createNotificationChannel(alertCh)
        }
    }

    private fun buildOngoingNotification(): Notification {
        val openIntent = Intent(this, MainActivity::class.java)
        val pi = PendingIntent.getActivity(
            this,
            0,
            openIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )
        return NotificationCompat.Builder(this, CH_SERVICE)
            .setContentTitle("Kadam Cash Active")
            .setContentText("Listening for cash & print announcements")
            .setSmallIcon(R.mipmap.ic_launcher)
            .setContentIntent(pi)
            .setOngoing(true)
            .build()
    }

    private fun startPolling() {
        scheduler?.shutdownNow()
        val exec = Executors.newSingleThreadScheduledExecutor()
        scheduler = exec
        exec.scheduleWithFixedDelay({
            try {
                pollOnce()
            } catch (_: Throwable) {
            }
        }, 1, 4, TimeUnit.SECONDS)
    }

    private fun pollOnce() {
        val prefs = getSharedPreferences(PREFS, Context.MODE_PRIVATE)
        val token = prefs.getString(KEY_TOKEN, "") ?: ""
        val soundOn = prefs.getBoolean(KEY_SOUND, true)
        if (token.isEmpty()) return

        // While foreground WebView is visible, WebView handles all alerts without double-playing.
        if (CashAlertState.isForeground) return

        val conn = (URL(ALERTS_URL).openConnection() as HttpURLConnection).apply {
            requestMethod = "GET"
            connectTimeout = 5000
            readTimeout = 5000
            setRequestProperty("X-Cash-Token", token)
        }
        val code = conn.responseCode
        if (code != 200) {
            conn.disconnect()
            return
        }
        val body = conn.inputStream.bufferedReader().use { it.readText() }
        conn.disconnect()

        val arr = JSONArray(body)
        if (isFirstPoll) {
            for (i in 0 until arr.length()) {
                val obj = arr.getJSONObject(i)
                val key = obj.optString("batchKey")
                val status = obj.optString("status")
                val method = obj.optString("paymentMethod")
                val printed = obj.optInt("isPrinted", 0)
                if (status == "pending" && method == "cash") CashAlertState.seenPending.add(key)
                if (status == "paid" || status == "accepted") CashAlertState.seenStarted.add(key)
                if (printed == 1) CashAlertState.seenReady.add(key)
            }
            isFirstPoll = false
            return
        }

        if (!soundOn) return

        for (i in 0 until arr.length()) {
            val obj = arr.getJSONObject(i)
            val key = obj.optString("batchKey")
            val name = obj.optString("customerName", "Customer")
            val status = obj.optString("status")
            val method = obj.optString("paymentMethod")
            val printType = obj.optString("printType", "bw")
            val printerName = obj.optString("printerName", "")
            val printed = obj.optInt("isPrinted", 0)
            val price = obj.optInt("totalPrice", 0)

            if (status == "pending" && method == "cash" && CashAlertState.seenPending.add(key)) {
                postPopup("New Cash Order: $name", "Collect ₹$price — Open Kadam Cash")
                playBellChime()
            }

            if ((status == "paid" || status == "accepted") && CashAlertState.seenStarted.add(key)) {
                postPopup("Printing: $name", "₹$price ($printType)")
                playPrinterRawMp3(printerName, printType)
            }

            if (printed == 1 && CashAlertState.seenReady.add(key)) {
                playBellChime()
            }
        }
    }

    private fun postPopup(title: String, msg: String) {
        val nm = getSystemService(NotificationManager::class.java) ?: return
        val openIntent = Intent(this, MainActivity::class.java)
        val pi = PendingIntent.getActivity(
            this,
            1,
            openIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )
        val notif = NotificationCompat.Builder(this, CH_ALERT)
            .setContentTitle(title)
            .setContentText(msg)
            .setSmallIcon(R.mipmap.ic_launcher)
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setAutoCancel(true)
            .setContentIntent(pi)
            .build()
        nm.notify((System.currentTimeMillis() % 10000).toInt() + 2000, notif)
    }

    private fun playBellChime() {
        audioExec.submit {
            try {
                val uri = RingtoneManager.getDefaultUri(RingtoneManager.TYPE_NOTIFICATION)
                val r = RingtoneManager.getRingtone(applicationContext, uri)
                r?.play()
                Thread.sleep(900)
            } catch (_: Throwable) {
            }
        }
    }

    private fun playPrinterRawMp3(printerName: String, printType: String) {
        val lower = printerName.lowercase()
        val isColor = printType == "color" || lower.contains("epson") || lower.contains("l6370") || lower.contains("hp")
        val isKonica = !isColor && (lower.contains("konica") || lower.contains("bizhub"))
        val resId = when {
            isColor -> R.raw.hp
            isKonica -> R.raw.konica
            else -> R.raw.kyocera
        }

        audioExec.submit {
            var mp: MediaPlayer? = null
            try {
                mp = MediaPlayer.create(applicationContext, resId)
                if (mp != null) {
                    mp.setAudioAttributes(
                        AudioAttributes.Builder()
                            .setUsage(AudioAttributes.USAGE_MEDIA)
                            .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
                            .build()
                    )
                    val done = java.util.concurrent.CountDownLatch(1)
                    mp.setOnCompletionListener { done.countDown() }
                    mp.setOnErrorListener { _, _, _ -> done.countDown(); true }
                    mp.start()
                    done.await(10, TimeUnit.SECONDS)
                }
            } catch (_: Throwable) {
            } finally {
                try { mp?.release() } catch (_: Throwable) {}
            }
        }
    }
}
