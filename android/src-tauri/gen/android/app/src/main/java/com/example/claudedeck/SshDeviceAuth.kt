package com.example.claudedeck

import android.app.Activity
import android.app.KeyguardManager
import android.content.Intent
import android.hardware.biometrics.BiometricManager.Authenticators
import android.hardware.biometrics.BiometricPrompt
import android.os.Build
import android.os.CancellationSignal
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import androidx.activity.result.contract.ActivityResultContracts
import androidx.annotation.RequiresApi
import java.util.UUID

/** Native-only SSH verification. No tokens, success flags or callbacks are exposed to JS. */
internal object SshDeviceAuth {
  private const val FOREGROUND = "请回到应用并解锁手机，再手动连接"
  private const val CANCELLED = "设备验证已取消，请手动连接"
  private const val UNAVAILABLE = "设备验证不可用，请检查系统锁屏设置"
  private val main = Handler(Looper.getMainLooper())
  private val gate = LoginGate(SystemClock::elapsedRealtime)
  @Volatile private var foreground: MainActivity? = null

  // Only the main thread accesses the system prompt and its lifecycle.
  private class Prompt(val owner: MainActivity, val ticket: LoginGate.Ticket) {
    var cleanup: () -> Unit = {}
    var verified = false
  }
  private var current: Prompt? = null

  fun resumed(activity: MainActivity) {
    foreground = activity
    current?.takeIf { it.owner === activity && it.verified }?.let { complete(it, "") }
  }

  fun paused(activity: MainActivity) {
    // The system PIN screen itself can temporarily obscure the activity.
    if (foreground === activity) foreground = null
  }

  fun leaving(activity: MainActivity) {
    current?.takeIf { it.owner === activity }?.let { complete(it, CANCELLED) }
  }

  fun close(generation: Long) {
    gate.close(generation)
    main.post { current?.takeUnless { gate.waiting(it.ticket) }?.let { dismiss(it) } }
  }

  fun authorize(generation: Long, target: String): String {
    if (Looper.myLooper() == main.looper) return UNAVAILABLE
    val owner = foreground ?: return FOREGROUND
    val ticket = gate.begin(generation) ?: return "验证正在进行或连接已取消"
    val request = Prompt(owner, ticket)
    main.post {
      if (!gate.waiting(ticket)) return@post
      current?.let { dismiss(it) }
      current = request
      try {
        val lock = owner.getSystemService(KeyguardManager::class.java)
        when {
          foreground !== owner || owner.isFinishing || owner.isDestroyed -> complete(request, FOREGROUND)
          lock?.isDeviceSecure != true -> complete(request, "请先在系统设置中启用锁屏密码")
          lock.isDeviceLocked -> complete(request, FOREGROUND)
          Build.VERSION.SDK_INT >= Build.VERSION_CODES.R -> biometric(request, target)
          else -> credential(request, lock, target)
        }
      } catch (_: Exception) {
        complete(request, UNAVAILABLE)
      }
    }
    val error = gate.await(ticket)
    main.post { dismiss(request) }
    return if (error.isEmpty() && foreground !== owner) FOREGROUND else error
  }

  private fun complete(prompt: Prompt, error: String) {
    if (current !== prompt || !gate.waiting(prompt.ticket)) return
    // A successful PIN result may arrive just before onResume. Hold it only
    // for the original activity and the original, still live, SSH operation.
    if (error.isEmpty() && foreground !== prompt.owner) {
      prompt.verified = true
      return
    }
    gate.finish(prompt.ticket, error)
    dismiss(prompt)
  }

  private fun dismiss(prompt: Prompt) {
    if (current !== prompt) return
    current = null
    runCatching { prompt.cleanup() }
  }

  @RequiresApi(Build.VERSION_CODES.R)
  private fun biometric(prompt: Prompt, target: String) {
    val signal = CancellationSignal()
    prompt.cleanup = { signal.cancel() }
    BiometricPrompt.Builder(prompt.owner)
      .setTitle("验证 SSH 登录")
      .setSubtitle(target)
      .setAllowedAuthenticators(Authenticators.BIOMETRIC_STRONG or Authenticators.DEVICE_CREDENTIAL)
      .build()
      .authenticate(signal, prompt.owner.mainExecutor, object : BiometricPrompt.AuthenticationCallback() {
        override fun onAuthenticationSucceeded(result: BiometricPrompt.AuthenticationResult) {
          complete(prompt, "")
        }

        override fun onAuthenticationError(code: Int, message: CharSequence) {
          val cancelled = code == BiometricPrompt.BIOMETRIC_ERROR_USER_CANCELED ||
            code == BiometricPrompt.BIOMETRIC_ERROR_CANCELED
          complete(prompt, if (cancelled) CANCELLED else UNAVAILABLE)
        }
      })
  }

  // Android 7–10 do not support the strong biometric + device credential combination.
  // Use a unique result key so a late PIN result cannot approve a different login.
  @Suppress("DEPRECATION")
  private fun credential(prompt: Prompt, lock: KeyguardManager, target: String) {
    val intent = lock.createConfirmDeviceCredentialIntent("验证 SSH 登录", target)
      ?: return complete(prompt, UNAVAILABLE)
    val launcher = prompt.owner.activityResultRegistry.register(
      "ssh-login-" + UUID.randomUUID(), ActivityResultContracts.StartActivityForResult()
    ) { result ->
      complete(prompt, if (result.resultCode == Activity.RESULT_OK) "" else CANCELLED)
    }
    prompt.cleanup = { launcher.unregister() }
    launcher.launch(intent.addFlags(Intent.FLAG_ACTIVITY_NO_USER_ACTION))
  }
}
