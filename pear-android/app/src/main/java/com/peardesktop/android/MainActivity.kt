package com.peardesktop.android

import android.Manifest
import android.annotation.SuppressLint
import android.app.Activity
import android.app.DownloadManager
import android.app.Notification
import android.app.NotificationManager
import android.app.PictureInPictureParams
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Color
import android.graphics.drawable.GradientDrawable
import android.media.AudioManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Environment
import android.util.Base64
import android.util.Log
import android.util.Rational
import android.util.TypedValue
import android.view.Gravity
import android.view.MotionEvent
import android.view.View
import android.view.ViewGroup
import android.webkit.ConsoleMessage
import android.webkit.CookieManager
import android.webkit.JavascriptInterface
import android.webkit.ServiceWorkerClient
import android.webkit.ServiceWorkerController
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import android.widget.ImageView
import android.widget.Toast
import org.json.JSONObject
import java.io.ByteArrayInputStream
import kotlin.math.abs

class MainActivity : Activity() {

    companion object {
        private const val TAG = "PearAndroid"
        private const val START_URL = "https://music.youtube.com"
        private const val TRUSTED_YTM_HOST = "music.youtube.com"
        private const val REQ_STORAGE_PERMISSION = 102
        private const val PREFS_NAME = "pear_desktop_prefs"
        private const val KEY_CONFIG = "config_json"
        private const val DESKTOP_USER_AGENT =
            "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36"
        private const val LOGIN_USER_AGENT =
            "Mozilla/5.0 (Linux; Android 14; SM-S921B) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.6723.107 Mobile Safari/537.36"

        private fun blockedResponse(method: String?): WebResourceResponse {
            val headers = mapOf(
                "Access-Control-Allow-Origin" to "https://music.youtube.com",
                "Access-Control-Allow-Credentials" to "true",
                "Access-Control-Allow-Methods" to "GET, POST, OPTIONS",
                "Access-Control-Allow-Headers" to "Content-Type, Authorization, X-Goog-Visitor-Id, X-Goog-AuthUser, X-Goog-PageId, X-Youtube-Client-Name, X-Youtube-Client-Version, X-Youtube-Bootstrap-Logged-In, X-Origin, Origin"
            )
            return if (method.equals("OPTIONS", ignoreCase = true)) {
                WebResourceResponse(
                    "text/plain",
                    "utf-8",
                    204,
                    "No Content",
                    headers,
                    ByteArrayInputStream(ByteArray(0))
                )
            } else {
                WebResourceResponse(
                    "text/plain",
                    "utf-8",
                    200,
                    "OK",
                    headers,
                    ByteArrayInputStream(ByteArray(0))
                )
            }
        }

        private fun isExactOrSubdomain(host: String, domain: String): Boolean =
            host == domain || host.endsWith(".$domain")

        private fun isTrustedYtmUri(uri: Uri?): Boolean =
            uri != null &&
                uri.scheme.equals("https", ignoreCase = true) &&
                uri.host?.lowercase() == TRUSTED_YTM_HOST

        private fun isGoogleAuthHost(host: String): Boolean =
            isExactOrSubdomain(host, "accounts.google.com") ||
                isExactOrSubdomain(host, "myaccount.google.com")

        private fun isAllowedInAppUri(uri: Uri?): Boolean {
            if (uri == null || !uri.scheme.equals("https", ignoreCase = true)) return false
            val host = uri.host?.lowercase() ?: return false
            return isExactOrSubdomain(host, "youtube.com") ||
                isExactOrSubdomain(host, "google.com") ||
                isExactOrSubdomain(host, "googleusercontent.com") ||
                isExactOrSubdomain(host, "gstatic.com") ||
                isExactOrSubdomain(host, "ytimg.com")
        }

        private val AD_TRACKER_PATTERNS = listOf(
            "doubleclick.net",
            "googlesyndication.com",
            "google-analytics.com",
            "googleadservices.com",
            "adservice.google.",
            "/pagead/",
            "/api/stats/ads",
            "/ptracking",
            "/youtubei/v1/log_event"
        )
    }

    private lateinit var webView: BackgroundWebView
    private var pearJsCache: String? = null
    private var pearCssCache: String? = null

    @Volatile
    private var doNotTrackEnabled = false


    @Volatile
    private var latestSongStateJson = "{}"

    @Volatile
    private var currentMainFrameUrl: String = START_URL

    private var pendingDownload: Pair<String, String>? = null

    private lateinit var apiServer: LocalApiServer

    @SuppressLint("SetJavaScriptEnabled", "ClickableViewAccessibility")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        WebView.setWebContentsDebuggingEnabled(true)
        requestNotificationPermissionIfNeeded()

        apiServer = LocalApiServer(
            getStateJson = { latestSongStateJson },
            onCommand = { channel, arg ->
                runOnUiThread {
                    val script = when (arg) {
                        is Number -> "window.__pearEmit && window.__pearEmit('$channel', $arg);"
                        else -> "window.__pearEmit && window.__pearEmit('$channel');"
                    }
                    webView.evaluateJavascript(script, null)
                }
            }
        )

        PlaybackService.commandListener = { channel, numericArg ->
            runOnUiThread {
                val script = if (numericArg != null) {
                    "window.__pearEmit && window.__pearEmit('$channel', $numericArg);"
                } else {
                    "window.__pearEmit && window.__pearEmit('$channel');"
                }
                webView.evaluateJavascript(script, null)
            }
        }

        val root = FrameLayout(this).apply {
            layoutParams = ViewGroup.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT
            )
            setBackgroundColor(Color.BLACK)
        }

        webView = BackgroundWebView(this).apply {
            layoutParams = FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT,
                FrameLayout.LayoutParams.MATCH_PARENT
            )
            setBackgroundColor(Color.BLACK)
        }

        val cookieManager = CookieManager.getInstance()
        cookieManager.setAcceptCookie(true)
        cookieManager.setAcceptThirdPartyCookies(webView, true)

        with(webView.settings) {
            javaScriptEnabled = true
            domStorageEnabled = true
            databaseEnabled = true
            mediaPlaybackRequiresUserGesture = false
            mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
            userAgentString = DESKTOP_USER_AGENT
            useWideViewPort = true
            loadWithOverviewMode = true
            setSupportMultipleWindows(true)
            javaScriptCanOpenWindowsAutomatically = true
            allowFileAccess = false
            cacheMode = WebSettings.LOAD_DEFAULT
        }

        // Also intercept custom-elements-es5-adapter.js inside YouTube Music's Service Worker
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
            try {
                ServiceWorkerController.getInstance().setServiceWorkerClient(object : ServiceWorkerClient() {
                    override fun shouldInterceptRequest(request: WebResourceRequest?): WebResourceResponse? {
                        val urlStr = request?.url?.toString() ?: return null
                        if (urlStr.contains("custom-elements-es5-adapter.js")) {
                            Log.i(TAG, "SW blocked custom-elements-es5-adapter.js")
                            return WebResourceResponse(
                                "application/javascript",
                                "utf-8",
                                ByteArrayInputStream(ByteArray(0))
                            )
                        }
                        if (doNotTrackEnabled) {
                            val lower = urlStr.lowercase()
                            if (AD_TRACKER_PATTERNS.any { lower.contains(it) }) {
                                return blockedResponse(request?.method)
                            }
                        }
                        return null
                    }
                })
            } catch (e: Exception) {
                Log.w(TAG, "ServiceWorkerClient setup failed", e)
            }
        }

        webView.addJavascriptInterface(PearAndroidBridge(), "PearAndroidBridge")

        webView.webChromeClient = object : WebChromeClient() {
            override fun onCreateWindow(
                view: WebView?,
                isDialog: Boolean,
                isUserGesture: Boolean,
                resultMsg: android.os.Message?
            ): Boolean {
                val transport = resultMsg?.obj as? WebView.WebViewTransport ?: return false
                // Never return the parent bridged WebView for window.open()
                val popupView = WebView(this@MainActivity).apply {
                    settings.javaScriptEnabled = true
                    webViewClient = object : WebViewClient() {
                        override fun shouldOverrideUrlLoading(
                            v: WebView,
                            request: WebResourceRequest
                        ): Boolean {
                            val uri = request.url
                            if (isAllowedInAppUri(uri)) {
                                webView.loadUrl(uri.toString())
                            } else {
                                runCatching { startActivity(Intent(Intent.ACTION_VIEW, uri)) }
                            }
                            v.destroy()
                            return true
                        }
                    }
                }
                transport.webView = popupView
                resultMsg.sendToTarget()
                return true
            }

            override fun onConsoleMessage(consoleMessage: ConsoleMessage): Boolean {
                val msg = consoleMessage.message()
                if (consoleMessage.messageLevel() == ConsoleMessage.MessageLevel.ERROR ||
                    msg.contains("Pear", ignoreCase = true)
                ) {
                    Log.e(TAG, "[JS ${consoleMessage.messageLevel()}] $msg (${consoleMessage.sourceId()}:${consoleMessage.lineNumber()})")
                }
                return super.onConsoleMessage(consoleMessage)
            }
        }

        webView.webViewClient = object : WebViewClient() {
            override fun shouldInterceptRequest(
                view: WebView?,
                request: WebResourceRequest?
            ): WebResourceResponse? {
                val urlStr = request?.url?.toString() ?: return null

                // Equivalent of Pear Desktop preload.ts removing custom-elements-es5-adapter.js
                // Fixes all mdui custom elements (navigation, album-actions, etc.)
                if (urlStr.contains("custom-elements-es5-adapter.js")) {
                    Log.i(TAG, "Blocked custom-elements-es5-adapter.js: $urlStr")
                    return WebResourceResponse(
                        "application/javascript",
                        "utf-8",
                        ByteArrayInputStream(ByteArray(0))
                    )
                }

                // Android port of do-not-track / ad & tracker blocking
                if (doNotTrackEnabled) {
                    val lower = urlStr.lowercase()
                    if (AD_TRACKER_PATTERNS.any { lower.contains(it) }) {
                        return blockedResponse(request?.method)
                    }
                }

                return super.shouldInterceptRequest(view, request)
            }

            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
                val uri = request.url
                val host = uri.host?.lowercase() ?: return true
                // Switch to clean mobile Chrome UA (no '; wv') for Google sign-in pages
                if (uri.scheme.equals("https", ignoreCase = true) && isGoogleAuthHost(host)) {
                    if (view.settings.userAgentString != LOGIN_USER_AGENT) {
                        view.settings.userAgentString = LOGIN_USER_AGENT
                    }
                    return false
                }
                if (isTrustedYtmUri(uri)) {
                    if (view.settings.userAgentString != DESKTOP_USER_AGENT) {
                        view.settings.userAgentString = DESKTOP_USER_AGENT
                    }
                    return false
                }
                if (isAllowedInAppUri(uri)) {
                    return false
                }
                return try {
                    startActivity(Intent(Intent.ACTION_VIEW, uri))
                    true
                } catch (_: Exception) {
                    true
                }
            }

            override fun onPageStarted(view: WebView, url: String?, favicon: android.graphics.Bitmap?) {
                super.onPageStarted(view, url, favicon)
                // Update trusted-caller URL immediately when main-frame navigation starts
                currentMainFrameUrl = url ?: ""
            }

            override fun onPageFinished(view: WebView, url: String?) {
                super.onPageFinished(view, url)
                currentMainFrameUrl = url ?: ""
                Log.i(TAG, "onPageFinished: $url")
                if (url != null && isTrustedYtmUri(Uri.parse(url))) {
                    injectPearDesktop(view)
                }
            }
        }

        val prefs = getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
        if (!prefs.getBoolean("cache_cleared_es5_v1", false)) {
            webView.clearCache(true)
            prefs.edit().putBoolean("cache_cleared_es5_v1", true).apply()
        }

        root.addView(webView)
        root.addView(createFloatingPearButton())

        setContentView(root)
        if (savedInstanceState != null) {
            webView.restoreState(savedInstanceState)
        } else {
            webView.loadUrl(START_URL)
        }
    }

    @SuppressLint("ClickableViewAccessibility")
    private fun createFloatingPearButton(): View {
        val sizePx = dp(52)
        val marginPx = dp(16)
        val bottomMarginPx = dp(96)

        val bg = GradientDrawable().apply {
            shape = GradientDrawable.OVAL
            setColor(Color.parseColor("#E618181C"))
            setStroke(dp(1.5f), Color.parseColor("#B3FF632F"))
        }

        val btn = ImageView(this).apply {
            setImageResource(R.drawable.pear_logo)
            scaleType = ImageView.ScaleType.FIT_CENTER
            val pad = dp(6)
            setPadding(pad, pad, pad, pad)
            background = bg
            elevation = dp(12).toFloat()
            layoutParams = FrameLayout.LayoutParams(sizePx, sizePx).apply {
                gravity = Gravity.END or Gravity.BOTTOM
                setMargins(marginPx, marginPx, marginPx, bottomMarginPx)
            }
        }

        var dX = 0f
        var dY = 0f
        var downX = 0f
        var downY = 0f
        var moved = false

        btn.setOnTouchListener { v, event ->
            when (event.actionMasked) {
                MotionEvent.ACTION_DOWN -> {
                    dX = v.x - event.rawX
                    dY = v.y - event.rawY
                    downX = event.rawX
                    downY = event.rawY
                    moved = false
                    true
                }
                MotionEvent.ACTION_MOVE -> {
                    val distX = abs(event.rawX - downX)
                    val distY = abs(event.rawY - downY)
                    if (distX > dp(6) || distY > dp(6)) {
                        moved = true
                        v.x = (event.rawX + dX).coerceIn(0f, (rootWidth(v) - v.width).toFloat())
                        v.y = (event.rawY + dY).coerceIn(0f, (rootHeight(v) - v.height).toFloat())
                    }
                    true
                }
                MotionEvent.ACTION_UP -> {
                    if (!moved) {
                        openPearSettings()
                    }
                    true
                }
                else -> false
            }
        }

        return btn
    }

    private fun rootWidth(v: View): Int = (v.parent as? View)?.width ?: resources.displayMetrics.widthPixels
    private fun rootHeight(v: View): Int = (v.parent as? View)?.height ?: resources.displayMetrics.heightPixels

    private fun dp(value: Int): Int =
        TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, value.toFloat(), resources.displayMetrics).toInt()

    private fun dp(value: Float): Int =
        TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, value, resources.displayMetrics).toInt()

    private fun openPearSettings() {
        webView.evaluateJavascript(
            """
            (function() {
              if (typeof window.__pearToggleSettings === 'function') {
                window.__pearToggleSettings();
                return 'OK';
              }
              if (window.pearFailure) {
                return 'FAIL:' + window.pearFailure;
              }
              return 'NOT_READY';
            })();
            """.trimIndent()
        ) { result ->
            Log.i(TAG, "openPearSettings result: $result")
            val clean = result?.trim('"') ?: ""
            if (clean != "OK") {
                val msg = if (clean.startsWith("FAIL:")) {
                    "Erreur plugins: ${clean.removePrefix("FAIL:").take(120)}"
                } else {
                    "Plugins en cours de chargement… (réessaie dans 2 s)"
                }
                Toast.makeText(this, msg, Toast.LENGTH_LONG).show()
                if (clean == "NOT_READY") {
                    injectPearDesktop(webView)
                }
            }
        }
    }

    override fun onSaveInstanceState(outState: Bundle) {
        super.onSaveInstanceState(outState)
        webView.saveState(outState)
    }

    @Deprecated("Deprecated in Java")
    override fun onBackPressed() {
        if (webView.canGoBack()) {
            webView.goBack()
        } else {
            moveTaskToBack(true)
        }
    }

    override fun onDestroy() {
        PlaybackService.commandListener = null
        apiServer.shutdown()
        CookieManager.getInstance().flush()
        super.onDestroy()
    }

    override fun onRequestPermissionsResult(
        requestCode: Int,
        permissions: Array<out String>,
        grantResults: IntArray
    ) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults)
        if (requestCode == REQ_STORAGE_PERMISSION) {
            val pending = pendingDownload
            pendingDownload = null
            if (pending != null && grantResults.isNotEmpty() && grantResults[0] == PackageManager.PERMISSION_GRANTED) {
                enqueueDownload(pending.first, pending.second)
            } else if (pending != null) {
                Toast.makeText(this, "Permission stockage refusée", Toast.LENGTH_SHORT).show()
            }
        }
    }

    private fun enqueueDownload(url: String, filename: String) {
        try {
            val dm = getSystemService(DOWNLOAD_SERVICE) as DownloadManager
            val req = DownloadManager.Request(Uri.parse(url))
                .setTitle(filename)
                .setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED)
                .setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, filename)
            dm.enqueue(req)
            Toast.makeText(this@MainActivity, "Téléchargement démarré: $filename", Toast.LENGTH_SHORT).show()
        } catch (e: Exception) {
            Log.e(TAG, "downloadUrl failed", e)
            Toast.makeText(this@MainActivity, "Échec du téléchargement", Toast.LENGTH_SHORT).show()
        }
    }

    private fun requestNotificationPermissionIfNeeded() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            if (checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
                requestPermissions(arrayOf(Manifest.permission.POST_NOTIFICATIONS), 101)
            }
        }
    }

    private fun loadAssetText(path: String): String {
        return assets.open(path).bufferedReader(Charsets.UTF_8).use { it.readText() }
    }

    private fun injectPearDesktop(view: WebView) {
        try {
            val css = pearCssCache ?: loadAssetText("desktop/pear.css").also { pearCssCache = it }
            val js = pearJsCache ?: loadAssetText("desktop/pear.js").also { pearJsCache = it }
            Log.i(TAG, "Injecting Pear Desktop bundle (css=${css.length} chars, js=${js.length} chars)")

            val cssB64 = Base64.encodeToString(css.toByteArray(Charsets.UTF_8), Base64.NO_WRAP)
            val cssInjector = """
                (function() {
                  if (document.getElementById('pear-android-bundle-css')) return 'ALREADY';
                  var style = document.createElement('style');
                  style.id = 'pear-android-bundle-css';
                  style.textContent = decodeURIComponent(escape(atob('$cssB64')));
                  (document.head || document.documentElement).appendChild(style);
                  return 'OK';
                })();
            """.trimIndent()
            view.evaluateJavascript(cssInjector) { res ->
                Log.i(TAG, "CSS injection result: $res")
            }

            val wrappedJs = """
                (function() {
                  if (window.__pearAndroidInjected) return 'ALREADY';
                  window.__pearAndroidInjected = true;
                  window.process = window.process || { env: {}, platform: 'android', arch: 'arm64', cwd: function() { return '/'; }, versions: {}, nextTick: function(fn) { Promise.resolve().then(fn); } };
                  window.global = window.global || window;
                  try {
                    $js
                    return 'OK';
                  } catch (e) {
                    window.pearFailure = String(e && e.stack ? e.stack : e);
                    console.error('[PearAndroid] Bundle error:', e);
                    return 'ERR:' + String(e);
                  }
                })();
            """.trimIndent()
            view.evaluateJavascript(wrappedJs) { res ->
                Log.i(TAG, "JS injection result: $res")
            }
        } catch (e: Exception) {
            Log.e(TAG, "Failed to inject Pear Desktop assets", e)
        }
    }

    private inner class BackgroundWebView(context: Context) : WebView(context) {
        override fun onWindowVisibilityChanged(visibility: Int) {
            super.onWindowVisibilityChanged(visibility)
        }
    }

    private inner class PearAndroidBridge {

        private fun isTrustedCaller(): Boolean =
            isTrustedYtmUri(runCatching { Uri.parse(currentMainFrameUrl) }.getOrNull())

        @JavascriptInterface
        fun getConfigJson(): String {
            if (!isTrustedCaller()) return "{}"
            val prefs = getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
            return prefs.getString(KEY_CONFIG, "{}") ?: "{}"
        }

        @JavascriptInterface
        fun saveConfigJson(json: String) {
            if (!isTrustedCaller()) return
            getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
                .edit()
                .putString(KEY_CONFIG, json)
                .apply()
        }

        @JavascriptInterface
        fun updateMediaState(json: String) {
            latestSongStateJson = json
            try {
                val obj = JSONObject(json)
                val isPaused = obj.optBoolean("isPaused", true)
                // Do NOT call requestAudioFocus() manually here: Chromium/WebView manages its own
                // AudioFocus natively, and requesting a second focus token causes Android to steal
                // focus from WebView and immediately pause playback.
                val intent = Intent(this@MainActivity, PlaybackService::class.java).apply {
                    action = PlaybackService.ACTION_UPDATE
                    putExtra(PlaybackService.EXTRA_TITLE, obj.optString("title", "Pear Desktop"))
                    putExtra(PlaybackService.EXTRA_ARTIST, obj.optString("artist", ""))
                    putExtra(PlaybackService.EXTRA_ALBUM, obj.optString("album", ""))
                    putExtra(PlaybackService.EXTRA_ARTWORK, obj.optString("artwork", ""))
                    putExtra(PlaybackService.EXTRA_IS_PAUSED, isPaused)
                    putExtra(PlaybackService.EXTRA_DURATION, obj.optLong("duration", 0L))
                    putExtra(PlaybackService.EXTRA_POSITION, obj.optLong("position", 0L))
                }
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                    startForegroundService(intent)
                } else {
                    startService(intent)
                }
            } catch (e: Exception) {
                Log.e(TAG, "updateMediaState failed", e)
            }
        }


        @JavascriptInterface
        fun notify(title: String, body: String) {
            runOnUiThread {
                try {
                    val nm = getSystemService(NOTIFICATION_SERVICE) as NotificationManager
                    val notif = Notification.Builder(this@MainActivity, PlaybackService.NOTIFY_CHANNEL_ID)
                        .setSmallIcon(R.drawable.ic_pear_notif)
                        .setContentTitle(title)
                        .setContentText(body)
                        .setAutoCancel(true)
                        .build()
                    nm.notify((System.currentTimeMillis() % 100000).toInt() + 2000, notif)
                } catch (e: Exception) {
                    Log.e(TAG, "notify failed", e)
                }
            }
        }

        @JavascriptInterface
        fun setDoNotTrack(enabled: Boolean) {
            if (!isTrustedCaller()) return
            doNotTrackEnabled = enabled
            Log.i(TAG, "do-not-track set to $enabled")
        }

        @JavascriptInterface
        fun setApiServer(enabled: Boolean, port: Int) {
            setApiServerWithAuth(enabled, port, "", false)
        }

        @JavascriptInterface
        fun setApiServerWithAuth(enabled: Boolean, port: Int, token: String, requireAuth: Boolean) {
            if (!isTrustedCaller()) return
            val safePort = if (port in 1024..65535) port else 26538
            if (enabled) {
                apiServer.start(safePort, token, requireAuth)
            } else {
                apiServer.stop()
            }
        }

        @JavascriptInterface
        fun downloadUrl(url: String, filename: String) {
            if (!isTrustedCaller()) return
            val parsed = runCatching { Uri.parse(url) }.getOrNull() ?: return
            if (!parsed.scheme.equals("https", ignoreCase = true) && !parsed.scheme.equals("http", ignoreCase = true)) {
                return
            }
            val safeName = filename.replace(Regex("[\\\\/:*?\"<>|]"), "_").take(120).ifBlank { "pear-track.mp4" }
            runOnUiThread {
                if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q &&
                    checkSelfPermission(Manifest.permission.WRITE_EXTERNAL_STORAGE) != PackageManager.PERMISSION_GRANTED
                ) {
                    pendingDownload = Pair(url, safeName)
                    requestPermissions(arrayOf(Manifest.permission.WRITE_EXTERNAL_STORAGE), REQ_STORAGE_PERMISSION)
                    return@runOnUiThread
                }
                enqueueDownload(url, safeName)
            }
        }

        @JavascriptInterface
        fun onPlayerReady() {
            Log.i(TAG, "YouTube Music player API ready with Pear Desktop plugins")
        }

        @JavascriptInterface
        fun enterPip() {
            runOnUiThread {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                    val params = PictureInPictureParams.Builder()
                        .setAspectRatio(Rational(16, 9))
                        .build()
                    enterPictureInPictureMode(params)
                }
            }
        }

        @JavascriptInterface
        fun reload() {
            runOnUiThread {
                webView.reload()
            }
        }

        @JavascriptInterface
        fun log(level: String, msg: String) {
            Log.d(TAG, "[$level] $msg")
        }
    }
}
