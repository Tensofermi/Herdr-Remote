package com.example.claudedeck

import android.graphics.Bitmap
import android.net.ConnectivityManager
import android.net.Network
import android.net.http.SslError
import android.os.Build
import android.os.Bundle
import android.os.SystemClock
import android.view.View
import android.view.ViewGroup
import android.webkit.JavascriptInterface
import android.webkit.RenderProcessGoneDetail
import android.webkit.SslErrorHandler
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Toast
import androidx.activity.OnBackPressedCallback
import androidx.activity.enableEdgeToEdge
import androidx.annotation.Keep
import androidx.annotation.RequiresApi
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import java.lang.ref.WeakReference

class MainActivity : TauriActivity() {
  companion object {
    // The native updater may submit a confirmation intent only while resumed.
    internal var foreground: WeakReference<MainActivity>? = null
      private set
    private const val EXIT_WINDOW_MS = 2000L
    // A page whose render process dies this often (crash on load) is not recreated again.
    private const val GONE_MAX = 3
    private const val GONE_WINDOW_MS = 60_000L
    private val goneAt = ArrayList<Long>() // uptime ms of recent render process deaths (across recreations)
  }

  private var web: WebView? = null
  private val direct = DirectBridge(this)
  private var keyboard = false
  private var barTop = 0    // status bar / cutout, px
  private var barBottom = 0 // navigation bar or gesture handle, px
  private var barLeft = 0
  private var barRight = 0
  private var lastRootBack = 0L // when back was pressed on the session list, uptime ms

  private var callback: ConnectivityManager.NetworkCallback? = null

  private fun observeNetwork() {
    val manager = getSystemService(ConnectivityManager::class.java) ?: return
    // Some OEMs limit callbacks. Keep the WebView online/visibility fallback.
    runCatching {
      val route = DefaultRoute(manager.activeNetwork)
      val observer = object : ConnectivityManager.NetworkCallback() {
        private fun notifyPage(available: Boolean) {
          val event = if (available) "herdr-network-changed" else "herdr-network-lost"
          runOnUiThread {
            if (!isDestroyed && !isFinishing && callback === this)
              web?.evaluateJavascript("window.dispatchEvent(new Event('$event'))", null)
          }
        }
        override fun onAvailable(network: Network) {
          if (route.available(network)) notifyPage(true)
        }
        override fun onLost(network: Network) {
          if (route.lost(network)) notifyPage(false)
        }
      }
      manager.registerDefaultNetworkCallback(observer)
      callback = observer
    }
  }

  override fun onResume() {
    super.onResume()
    foreground = WeakReference(this)
  }

  override fun onPause() {
    if (foreground?.get() === this) foreground = null
    super.onPause()
  }

  override fun onDestroy() {
    callback?.let { listener ->
      callback = null
      runCatching { getSystemService(ConnectivityManager::class.java)?.unregisterNetworkCallback(listener) }
    }
    super.onDestroy()
  }

  override fun onCreate(savedInstanceState: Bundle?) {
    enableEdgeToEdge()
    super.onCreate(savedInstanceState)
    SshKeepAliveService.prepareNotifications(this)
    observeNetwork()
    // Edge-to-edge windows are not resized for the keyboard: lift the WebView
    // above it ourselves, so the composer stays visible while typing, and tell
    // the page, which then drops its own navigation-bar padding (that bar is
    // under the keyboard).
    // Some WebViews report env(safe-area-inset-*) as zero. Keep the bottom
    // row above the gesture bar even on those devices.
    ViewCompat.setOnApplyWindowInsetsListener(findViewById<View>(android.R.id.content)) { v, insets ->
      val ime = insets.getInsets(WindowInsetsCompat.Type.ime()).bottom
      v.setPadding(0, 0, 0, ime)
      val bars = insets.getInsets(WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout())
      if (bars.top != barTop || bars.bottom != barBottom || bars.left != barLeft || bars.right != barRight) {
        barTop = bars.top
        barBottom = bars.bottom
        barLeft = bars.left
        barRight = bars.right
        pushBars()
      }
      setKeyboard(ime > 0)
      insets
    }
  }

  override fun onWebViewCreate(webView: WebView) {
    web = webView
    // Back walks up the page's history (session → list). On the list itself one
    // press only warns; a second one within EXIT_WINDOW_MS goes to the desktop.
    // The page shows the hint in its own style and decides (window.__herdrBack);
    // a page without it gets the system Toast. The task is moved back rather
    // than finished, so the app and its connection are still there when it is
    // opened again. Added after Wry's own callback, so this one runs.
    onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
      override fun handleOnBackPressed() {
        val w = web
        if (w != null && w.canGoBack()) { w.goBack(); return }
        if (w == null) { nativeBack(); return }
        w.evaluateJavascript("window.__herdrBack?window.__herdrBack():''") { r ->
          when (r) {
            "\"exit\"" -> moveTaskToBack(true)
            "\"hint\"" -> {}
            else -> nativeBack()
          }
        }
      }
    })
    // The page reads the bar sizes itself when it starts (window.HerdrBars.get()):
    // values pushed before it loads land on the previous document and are lost.
    webView.addJavascriptInterface(Bars(), "HerdrBars")
    direct.install(webView)
    pushKeyboard()
    pushBars()
    // In case the interface is attached after the first load: push again once it runs.
    webView.postDelayed({ pushBars() }, 1000)
    webView.postDelayed({ pushBars() }, 3000)
    // Wry sets its WebViewClient right after this call: wrapped once it is there.
    webView.post { if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) guardRenderer(webView) }
  }

  // A render process that died (killed for memory in the background, or
  // crashed) takes the whole app down unless handled. Handled: the dead WebView
  // is dropped and the activity recreated; Wry builds a new WebView for it (as
  // after a configuration change) and the page loads again.
  @RequiresApi(Build.VERSION_CODES.O)
  private fun guardRenderer(webView: WebView) {
    val inner = webView.webViewClient
    if (inner is RenderGuard) return
    webView.webViewClient = RenderGuard(inner)
  }

  private fun renderGone(view: WebView) {
    if (web === view) {
      direct.detach()
      // A dead renderer cannot run the pagehide cleanup.
      SshKeepAliveService.stop(this)
    }
    (view.parent as? ViewGroup)?.removeView(view)
    view.destroy()
    if (web === view) web = null
    val now = SystemClock.uptimeMillis()
    goneAt.removeAll { now - it > GONE_WINDOW_MS }
    goneAt.add(now)
    if (isFinishing || isDestroyed) return
    if (goneAt.size > GONE_MAX) finish() else recreate()
  }

  // Wry's client with everything passed through, plus onRenderProcessGone.
  @RequiresApi(Build.VERSION_CODES.O)
  private inner class RenderGuard(private val inner: WebViewClient) : WebViewClient() {
    override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? = inner.shouldInterceptRequest(view, request)
    override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean = inner.shouldOverrideUrlLoading(view, request)
    override fun onPageStarted(view: WebView, url: String, favicon: Bitmap?) = inner.onPageStarted(view, url, favicon)
    override fun onPageFinished(view: WebView, url: String) {
      inner.onPageFinished(view, url)
      // Restore insets even if the user reloaded with the keyboard already open.
      if (web === view) { pushBars(); pushKeyboard() }
    }
    override fun onPageCommitVisible(view: WebView, url: String) = inner.onPageCommitVisible(view, url)
    override fun onLoadResource(view: WebView, url: String) = inner.onLoadResource(view, url)
    override fun doUpdateVisitedHistory(view: WebView, url: String, isReload: Boolean) = inner.doUpdateVisitedHistory(view, url, isReload)
    override fun onReceivedError(view: WebView, request: WebResourceRequest, error: WebResourceError) = inner.onReceivedError(view, request, error)
    override fun onReceivedHttpError(view: WebView, request: WebResourceRequest, errorResponse: WebResourceResponse) = inner.onReceivedHttpError(view, request, errorResponse)
    override fun onReceivedSslError(view: WebView, handler: SslErrorHandler, error: SslError) = inner.onReceivedSslError(view, handler, error)
    override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
      runOnUiThread { renderGone(view) }
      return true
    }
  }

  private fun nativeBack() {
    val now = SystemClock.uptimeMillis()
    if (now - lastRootBack < EXIT_WINDOW_MS) {
      lastRootBack = 0L
      moveTaskToBack(true)
    } else {
      lastRootBack = now
      Toast.makeText(this, "再按一次返回桌面", Toast.LENGTH_SHORT).show()
    }
  }

  @Keep
  inner class Bars {
    @JavascriptInterface
    fun get(): String = "{\"top\":$barTop,\"bottom\":$barBottom,\"left\":$barLeft,\"right\":$barRight}"
  }

  // Later changes (rotation, gesture vs. button navigation): device pixels, the
  // page divides by devicePixelRatio.
  private fun pushBars() {
    web?.post {
      web?.evaluateJavascript(
        "window.__herdrBars={top:$barTop,bottom:$barBottom,left:$barLeft,right:$barRight};(window.__herdrApplyBars||function(){})()", null)
    }
  }

  private fun setKeyboard(open: Boolean) {
    if (open == keyboard) return
    keyboard = open
    pushKeyboard()
  }

  private fun pushKeyboard() {
    web?.post { web?.evaluateJavascript("document.documentElement.classList.toggle('kb-open', $keyboard)", null) }
  }
}
