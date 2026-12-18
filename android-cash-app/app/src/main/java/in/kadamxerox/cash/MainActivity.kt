package `in`.kadamxerox.cash

import android.Manifest
import android.annotation.SuppressLint
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.webkit.JavascriptInterface
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.appcompat.app.AppCompatActivity
import androidx.core.app.ActivityCompat
import androidx.core.content.ContextCompat

class MainActivity : AppCompatActivity() {

    private lateinit var webView: WebView
    private val appUrl = "https://kadamxerox.co.in/cash.html"

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        requestNotificationPermissionIfNeeded()

        webView = WebView(this).apply {
            settings.javaScriptEnabled = true
            settings.domStorageEnabled = true
            settings.databaseEnabled = true
            settings.mediaPlaybackRequiresUserGesture = false
            settings.cacheMode = WebSettings.LOAD_DEFAULT
            addJavascriptInterface(NativeBridge(), "AndroidBridge")

            webViewClient = object : WebViewClient() {
                override fun shouldOverrideUrlLoading(view: WebView?, request: WebResourceRequest?): Boolean {
                    val url = request?.url?.toString() ?: return false
                    if (url.startsWith("https://kadamxerox.co.in") || url.startsWith("https://www.kadamxerox.co.in")) {
                        return false
                    }
                    startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url)))
                    return true
                }
            }
        }

        setContentView(webView)
        webView.loadUrl(appUrl)

        val prefs = getSharedPreferences(CashAlertService.PREFS, Context.MODE_PRIVATE)
        if (!prefs.getString(CashAlertService.KEY_TOKEN, "").isNullOrEmpty()) {
            startCashAlertService()
        }
    }

    override fun onResume() {
        super.onResume()
        CashAlertState.isForeground = true
    }

    override fun onPause() {
        CashAlertState.isForeground = false
        super.onPause()
    }

    @Deprecated("Deprecated in Java")
    override fun onBackPressed() {
        if (this::webView.isInitialized && webView.canGoBack()) {
            webView.goBack()
        } else {
            super.onBackPressed()
        }
    }

    private fun requestNotificationPermissionIfNeeded() {
        if (Build.VERSION.SDK_INT >= 33) {
            if (ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS)
                != PackageManager.PERMISSION_GRANTED
            ) {
                ActivityCompat.requestPermissions(this, arrayOf(Manifest.permission.POST_NOTIFICATIONS), 101)
            }
        }
    }

    private fun startCashAlertService() {
        val intent = Intent(this, CashAlertService::class.java)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            startForegroundService(intent)
        } else {
            startService(intent)
        }
    }

    inner class NativeBridge {
        @JavascriptInterface
        fun syncState(token: String, soundOn: Boolean) {
            getSharedPreferences(CashAlertService.PREFS, Context.MODE_PRIVATE)
                .edit()
                .putString(CashAlertService.KEY_TOKEN, token)
                .putBoolean(CashAlertService.KEY_SOUND, soundOn)
                .apply()

            if (token.isNotEmpty()) {
                runOnUiThread { startCashAlertService() }
            }
        }

        @JavascriptInterface
        fun markBatchAnnounced(batchKey: String) {
            if (batchKey.startsWith("pending:")) {
                CashAlertState.seenPending.add(batchKey.removePrefix("pending:"))
            } else if (batchKey.isNotEmpty()) {
                CashAlertState.seenStarted.add(batchKey)
            }
        }
    }
}
