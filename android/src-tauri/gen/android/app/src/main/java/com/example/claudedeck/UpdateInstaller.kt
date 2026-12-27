package com.example.claudedeck

import android.content.Context
import android.content.Intent
import android.content.pm.ApplicationInfo
import android.content.pm.PackageInfo
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.provider.Settings
import androidx.annotation.Keep
import androidx.core.content.FileProvider
import java.io.File
import java.util.concurrent.FutureTask
import java.util.concurrent.TimeUnit

class UpdateProvider : FileProvider()

internal fun updateApkVersion(cache: File, apk: File): String? {
  val folder = apk.parentFile ?: return null
  if (!apk.isAbsolute || folder.parentFile != cache.resolve("herdr-updates") ||
      !folder.name.matches(Regex("[0-9a-f]{32}"))) return null
  // Allow a system alias for cacheDir but no symlinks anywhere below it.
  val expected = cache.canonicalFile.resolve("herdr-updates").resolve(folder.name).resolve(apk.name)
  if (!apk.isFile || apk.canonicalFile != expected) return null
  return Regex("Herdr-Remote-([0-9]+\\.[0-9]+\\.[0-9]+)-arm64\\.apk")
    .matchEntire(apk.name)?.groupValues?.get(1)
}

/** Constructed only by Rust via JNI. No URI, path or intent comes from the WebView. */
@Keep
@Suppress("DEPRECATION")
internal class UpdateInstaller(private val context: Context) {
  private val pm = context.packageManager

  fun install(path: String): String {
    val invalid = "更新安装包无效，请重新下载"
    val apk = File(path)
    val version = updateApkVersion(context.cacheDir, apk) ?: return invalid

    val flags = if (Build.VERSION.SDK_INT >= 28) PackageManager.GET_SIGNING_CERTIFICATES
      else PackageManager.GET_SIGNATURES
    val archive = pm.getPackageArchiveInfo(path, flags) ?: return invalid
    val installed = pm.getPackageInfo(context.packageName, flags)
    val appFlags = archive.applicationInfo?.flags ?: return invalid
    if (archive.packageName != context.packageName || archive.versionName != version ||
        appFlags and (ApplicationInfo.FLAG_DEBUGGABLE or ApplicationInfo.FLAG_TEST_ONLY) != 0) return invalid
    val signer = installed.signer() ?: return "无法确认本机应用的签名，已停止更新"
    if (archive.signer() != signer) return "安装包签名与本机应用不一致，已停止更新"
    if (archive.code() <= installed.code()) return "安装包版本未高于当前版本，已停止更新"

    if (Build.VERSION.SDK_INT >= 26) {
      if (!pm.canRequestPackageInstalls()) {
        return launch(Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
          Uri.fromParts("package", context.packageName, null)), "permission")
      }
    } else if (Settings.Secure.getInt(context.contentResolver, Settings.Secure.INSTALL_NON_MARKET_APPS, 0) != 1) {
      return launch(Intent(Settings.ACTION_SECURITY_SETTINGS), "permission")
    }
    val uri = FileProvider.getUriForFile(context, context.packageName + ".updates", apk)
    val intent = Intent(Intent.ACTION_INSTALL_PACKAGE)
      .setDataAndType(uri, "application/vnd.android.package-archive")
      .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
    return launch(intent, "installer")
  }

  // Require the one current signer, never a past signing certificate.
  private fun PackageInfo.signer() = if (Build.VERSION.SDK_INT >= 28)
    signingInfo?.apkContentsSigners?.singleOrNull() else signatures?.singleOrNull()

  private fun PackageInfo.code() = if (Build.VERSION.SDK_INT >= 28) longVersionCode else versionCode.toLong()

  private fun launch(intent: Intent, success: String): String {
    val failure = if (success == "permission") "无法打开系统安装权限设置，请在系统设置中手动允许"
      else "无法打开系统安装程序，请检查系统设置"
    val target = pm.queryIntentActivities(intent, PackageManager.MATCH_DEFAULT_ONLY or PackageManager.MATCH_SYSTEM_ONLY)
      .mapNotNull { it.activityInfo }.firstOrNull { it.exported } ?: return failure
    intent.setClassName(target.packageName, target.name)
    val task = FutureTask {
      val activity = MainActivity.foreground?.get()
      if (activity == null || activity.isFinishing || activity.isDestroyed) "请回到应用前台后重试更新"
      else {
        activity.startActivity(intent)
        success
      }
    }
    // A queued launch must not unexpectedly surface after a timeout.
    return try {
      val main = Looper.getMainLooper()
      if (Looper.myLooper() == main) task.run() else if (!Handler(main).post(task)) return failure
      task.get(5, TimeUnit.SECONDS)
    } catch (_: Exception) {
      task.cancel(false)
      failure
    }
  }
}
