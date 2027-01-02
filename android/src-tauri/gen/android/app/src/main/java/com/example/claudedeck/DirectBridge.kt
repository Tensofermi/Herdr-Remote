package com.example.claudedeck

import android.Manifest
import android.app.Activity
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.provider.Settings
import android.speech.RecognizerIntent
import android.webkit.JavascriptInterface
import android.webkit.WebView
import androidx.activity.result.PickVisualMediaRequest
import androidx.core.app.NotificationManagerCompat
import androidx.core.view.WindowCompat
import androidx.activity.result.contract.ActivityResultContracts
import androidx.annotation.Keep
import androidx.lifecycle.ViewModel
import androidx.lifecycle.ViewModelProvider
import androidx.lifecycle.lifecycleScope
import androidx.lifecycle.viewModelScope
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import org.json.JSONObject
import java.util.UUID
import kotlin.coroutines.resume

// Retain the pending export across activity recreation, never in saved state
// or on disk. No Activity, WebView or session credentials belong here.
@Keep
internal class PendingPreviewExport : ViewModel() {
  var body: String? = null
}

/** Synchronous key operations run on WebView's bridge thread. Activity results
 * return only to the bundled Tauri origin. No gallery or microphone permission. */
@Keep
internal class DirectBridge(private val activity: MainActivity) {
  companion object {
    private var lastBase = 0L
  }

  private val keys by lazy { DirectKeyStore(activity.applicationContext) }
  private var view: WebView? = null
  private var recognizing: String? = null
  private var picking: String? = null
  private val token = UUID.randomUUID().toString()
  private val resultScope = UUID.randomUUID().toString()
  private val origins = setOf("http://tauri.localhost", "https://tauri.localhost")
  private val local = origins.joinToString(" || ") { "location.origin === '$it'" }

  fun install(web: WebView) {
    // addJavascriptInterface alone exposes methods to EVERY origin and frame.
    // A random capability is captured only by the local top frame's closure.
    // Fail closed on an old WebView with no origin-scoped document scripts.
    if (!WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)) return
    view = web
    web.addJavascriptInterface(this, "__herdrDirectNative")
    WebViewCompat.addDocumentStartJavaScript(web, """
      (() => {
        if (self !== top || !($local)) return;
        const key = '$token';
        const bridge = () => window.__herdrDirectNative;
        const chunks = [];
        let chunkRequest;
        Object.defineProperty(window, 'HerdrNative', { value: Object.freeze({
          keepAlive: on => bridge().keepAlive(key, on),
          canNotify: () => bridge().canNotify(key),
          askNotify: () => bridge().askNotify(key)
        }) });
        Object.defineProperty(window, 'HerdrDirect', { value: Object.freeze({
          generationBase: () => bridge().generationBase(key),
          keyState: () => bridge().keyState(key),
          previousPublicKey: () => bridge().previousPublicKey(key),
          publicKey: () => bridge().publicKey(key),
          copyPublicKey: () => bridge().copyPublicKey(key),
          appSettings: () => bridge().appSettings(key),
          chatBars: dark => bridge().chatBars(key, dark),
          voice: (request = '') => bridge().voice(key, request),
          pickImages: (request = '') => bridge().pickImages(key, request),
          savePreview: (name, url) => {
            // Keep each bridge call well below WebView message limits.
            for (let i = 0; i < url.length; i += 65536) {
              if (!bridge().savePart(key, name, url.slice(i, i + 65536), i === 0, i + 65536 >= url.length)) return false;
            }
            return true;
          }
        }) });
        Object.defineProperty(window, '__herdrDirectPart', { value: (part, first, last, request) => {
          if (first) { chunks.length = 0; chunkRequest = request; }
          if (chunkRequest !== request) return;
          chunks.push(part);
          if (last) {
            const data = chunks.join('');
            chunks.length = 0;
            chunkRequest = undefined;
            if (window.__herdrPhoto) window.__herdrPhoto(data, '', request);
          }
        }});
      })();
    """.trimIndent(), origins)
  }

  fun detach() { view = null }

  // Only the bundled top frame can change background service state or ask
  // Android for notification permission. Ignore queued calls from dead views.
  @JavascriptInterface
  fun keepAlive(auth: String?, on: Boolean) {
    if (auth != token) return
    activity.runOnUiThread {
      if (view == null || activity.isDestroyed || activity.isFinishing) return@runOnUiThread
      if (on) SshKeepAliveService.start(activity) else SshKeepAliveService.stop(activity)
    }
  }

  @JavascriptInterface
  fun canNotify(auth: String?): Boolean =
    auth == token && NotificationManagerCompat.from(activity).areNotificationsEnabled()

  @JavascriptInterface
  fun askNotify(auth: String?) {
    if (auth != token || Build.VERSION.SDK_INT < 33) return
    activity.runOnUiThread {
      if (view == null || activity.isDestroyed || activity.isFinishing) return@runOnUiThread
      if (activity.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED)
        activity.requestPermissions(arrayOf(Manifest.permission.POST_NOTIFICATIONS), 7001)
    }
  }

  // Reserve non-overlapping ranges per document, including WebView recreation
  // in the same process or a backwards wall-clock adjustment. JS uses doubles.
  @JavascriptInterface
  fun generationBase(auth: String?): Double = synchronized(DirectBridge::class.java) {
    if (auth != token) return 0.0
    lastBase = maxOf(System.currentTimeMillis() * 1000L, lastBase + 1_000_000L)
    lastBase.toDouble()
  }

  @JavascriptInterface
  fun chatBars(auth: String?, darkBackground: Boolean) {
    if (auth != token) return
    activity.runOnUiThread {
      if (view == null || activity.isDestroyed || activity.isFinishing) return@runOnUiThread
      val darkIcons = !darkBackground
      val window = activity.window
      WindowCompat.getInsetsController(window, window.decorView).apply {
        isAppearanceLightStatusBars = darkIcons
        isAppearanceLightNavigationBars = darkIcons
      }
    }
  }

  // Open this app's system page only. HyperOS background limits remain
  // entirely under the owner's control.
  @JavascriptInterface
  fun appSettings(auth: String?) {
    if (auth != token) return
    activity.runOnUiThread {
      val intent = Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.fromParts("package", activity.packageName, null))
      try { activity.startActivity(intent) } catch (_: Exception) {
        android.widget.Toast.makeText(activity, "请在系统设置中打开应用详情", android.widget.Toast.LENGTH_SHORT).show()
      }
    }
  }

  @JavascriptInterface
  fun keyState(auth: String?): String {
    if (auth != token) return "unavailable"
    return try { keys.keyState() } catch (_: Exception) { "unavailable" }
  }

  @JavascriptInterface
  fun previousPublicKey(auth: String?): String {
    if (auth != token) return ""
    return try { keys.previousPublicKey() } catch (_: Exception) { "" }
  }

  @JavascriptInterface
  fun publicKey(auth: String?): String {
    if (auth != token) return ""
    return try { keys.publicKey() } catch (_: Exception) { "" }
  }

  @JavascriptInterface
  fun copyPublicKey(auth: String?): Boolean {
    val pub = publicKey(auth)
    if (pub.isBlank()) return false
    return try {
      val clipboard = activity.getSystemService(ClipboardManager::class.java) ?: return false
      clipboard.setPrimaryClip(ClipData.newPlainText("SSH 公钥", pub))
      true
    } catch (_: Exception) { false }
  }

  // Guard asynchronous replies independently of the page that opened the picker.
  private fun reply(js: String, complete: ((Boolean) -> Unit)? = null) {
    val web = view
    if (web == null || activity.isDestroyed || activity.isFinishing) {
      complete?.invoke(false)
      return
    }
    val code = "(() => { if (self !== top || !($local) || !window.HerdrDirect) return false; $js; return true })()"
    try { web.evaluateJavascript(code) { complete?.invoke(it == "true") } }
    catch (_: Exception) { complete?.invoke(false) }
  }

  // The system picker supplies the destination. No filesystem path comes
  // from the report, the SSH server or the WebView.
  private val exportParts = StringBuilder()
  private val pendingExport by lazy {
    ViewModelProvider(activity)[PendingPreviewExport::class.java]
  }

  private fun saveToast(message: String) {
    android.widget.Toast.makeText(activity, message, android.widget.Toast.LENGTH_SHORT).show()
  }

  private val savePicker = activity.activityResultRegistry.register("herdr-preview-export", activity,
    ActivityResultContracts.StartActivityForResult()) { result ->
    val body = pendingExport.body
    pendingExport.body = null
    if (result.resultCode != Activity.RESULT_OK) return@register
    if (body == null) {
      // The system delivered a result to a new process. Do not touch its URI.
      saveToast("保存已中断，请重新打开文件预览并保存")
      return@register
    }
    val uri = result.data?.data
    if (uri == null || uri.scheme != "content") {
      saveToast("无法使用这个保存位置")
      return@register
    }
    val app = activity.applicationContext
    pendingExport.viewModelScope.launch {
      try {
        withContext(Dispatchers.IO) {
          val data = android.util.Base64.decode(body, android.util.Base64.NO_WRAP)
          val dest = app.contentResolver.openOutputStream(uri, "wt") ?: error("save")
          dest.use { it.write(data) }
        }
        android.widget.Toast.makeText(app, "文件已保存", android.widget.Toast.LENGTH_SHORT).show()
      } catch (e: CancellationException) { throw e }
        catch (_: Exception) {
          android.widget.Toast.makeText(app, "保存失败，请检查目标位置和剩余空间", android.widget.Toast.LENGTH_SHORT).show()
        }
    }
  }

  @JavascriptInterface
  fun savePart(auth: String?, name: String?, part: String?, first: Boolean, last: Boolean): Boolean {
    if (auth != token || name == null || part == null || part.length > 65536) return false
    if (first) exportParts.setLength(0)
    if (exportParts.length + part.length > 11200000) return false
    exportParts.append(part)
    if (!last) return true
    val url = exportParts.toString()
    exportParts.setLength(0)
    exportParts.trimToSize()
    val mime = url.substringBefore(';').removePrefix("data:")
    val ext = when (mime) {
      "image/jpeg" -> "jpg"
      "image/gif" -> "gif"
      "image/webp" -> "webp"
      "image/png" -> "png"
      "text/html" -> "html"
      "text/plain" -> "txt"
      "text/markdown" -> "md"
      "application/pdf" -> "pdf"
      else -> return false
    }
    if (!url.startsWith("data:$mime;base64,")) return false
    val data = url.substringAfter(',')
    val size = data.length / 4 * 3 - data.takeLast(2).count { it == '=' }
    val limit = (if (mime.startsWith("text/")) 2 else 8) * 1024 * 1024
    if (data.length % 4 != 0 || size !in 1..limit) return false
    val label = name.substringBeforeLast('.').filter { it.isLetterOrDigit() || it in "_- " }.take(80).trim().ifEmpty { "file" }
    activity.runOnUiThread {
      if (view == null || activity.isDestroyed || activity.isFinishing) return@runOnUiThread
      if (pendingExport.body != null) {
        saveToast("请先完成上一次保存")
        return@runOnUiThread
      }
      pendingExport.body = data
      try {
        savePicker.launch(Intent(Intent.ACTION_CREATE_DOCUMENT).apply {
          addCategory(Intent.CATEGORY_OPENABLE)
          type = mime
          putExtra(Intent.EXTRA_TITLE, "Herdr-$label.$ext")
        })
      } catch (_: Exception) {
        pendingExport.body = null
        saveToast("无法打开文件保存位置")
      }
    }
    return true
  }

  private fun voiceResult(text: String, error: String, request: String) {
    if (recognizing == request) recognizing = null
    reply("if(window.__herdrVoice) window.__herdrVoice(${JSONObject.quote(text)},${JSONObject.quote(error)},${JSONObject.quote(request)})")
  }

  // Old activity results must not be rebound to the next activity's request.
  private val speech = activity.activityResultRegistry.register("voice-$resultScope", activity, ActivityResultContracts.StartActivityForResult()) { result ->
    val request = recognizing ?: return@register
    val text = try {
      result.data?.getStringArrayListExtra(RecognizerIntent.EXTRA_RESULTS)?.firstOrNull()?.trim().orEmpty()
    } catch (_: RuntimeException) { "" }
    when {
      result.resultCode == Activity.RESULT_OK && text.isNotEmpty() -> voiceResult(text, "", request)
      result.resultCode == Activity.RESULT_CANCELED -> voiceResult("", "", request)
      else -> voiceResult("", "未识别到语音，请重试或使用系统输入法语音输入", request)
    }
  }

  @JavascriptInterface
  fun voice(auth: String?, request: String?) {
    if (auth != token) return
    activity.runOnUiThread {
      val id = request.orEmpty()
      if (recognizing != null) {
        if (recognizing != id) voiceResult("", "上次语音识别尚未结束，请稍后重试", id)
        return@runOnUiThread
      }
      recognizing = id
      try {
        speech.launch(Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH).apply {
          putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM)
          putExtra(RecognizerIntent.EXTRA_LANGUAGE, "zh-CN")
          putExtra(RecognizerIntent.EXTRA_MAX_RESULTS, 1)
          putExtra(RecognizerIntent.EXTRA_PROMPT, "请说出要输入的内容")
        })
      } catch (_: Exception) {
        voiceResult("", "设备没有可用的语音识别服务，请使用系统输入法语音输入", id)
      }
    }
  }

  private fun photoNotice(error: String, request: String) {
    reply("if(window.__herdrPhoto) window.__herdrPhoto('',${JSONObject.quote(error)},${JSONObject.quote(request)})")
  }

  private suspend fun deliverPhoto(data: String, request: String): Boolean {
    // 64 KiB at a time with backpressure. Only one encoded image is retained.
    var offset = 0
    while (offset < data.length) {
      val end = minOf(offset + 65536, data.length)
      val part = data.substring(offset, end) // JPEG Base64.NO_WRAP, no JS metacharacters
      val ok = withTimeoutOrNull(15_000) {
        suspendCancellableCoroutine<Boolean> { continuation ->
          reply("window.__herdrDirectPart('$part',${offset == 0},${end == data.length},${JSONObject.quote(request)})") {
            if (continuation.isActive) continuation.resume(it)
          }
        }
      }
      if (ok != true) return false
      offset = end
    }
    return true
  }

  private fun selected(uris: List<Uri>) {
    val request = picking ?: return
    activity.lifecycleScope.launch {
      try {
        if (uris.size > 4) photoNotice("一次最多选择四张图片，已取前四张", request)
        for (uri in uris.take(4)) {
          try {
            val data = withContext(Dispatchers.IO) { DirectPhoto.jpeg(activity.contentResolver, uri) }
            if (!deliverPhoto(data, request)) {
              photoNotice("传输图片失败，请重新选择", request)
              break
            }
          } catch (e: CancellationException) { throw e }
          catch (_: OutOfMemoryError) { photoNotice("内存不足，请改选较小的图片", request); break }
          catch (_: Exception) { photoNotice("无法读取或压缩这张图片，请尝试其他图片", request) }
        }
      } finally {
        picking = null
        photoNotice("", request)
      }
    }
  }

  private val picker = activity.activityResultRegistry.register("photo-$resultScope", activity, ActivityResultContracts.PickMultipleVisualMedia(4)) { selected(it) }

  @JavascriptInterface
  fun pickImages(auth: String?, request: String?) {
    if (auth != token) return
    activity.runOnUiThread {
      val id = request.orEmpty()
      if (picking != null) {
        if (picking != id) {
          photoNotice("上次选图尚未结束，请稍后重试", id)
          photoNotice("", id)
        }
        return@runOnUiThread
      }
      picking = id
      try { picker.launch(PickVisualMediaRequest(ActivityResultContracts.PickVisualMedia.ImageOnly)) }
      catch (_: Exception) {
        picking = null
        photoNotice("无法打开系统图片选择器", id)
        photoNotice("", id)
      }
    }
  }
}
