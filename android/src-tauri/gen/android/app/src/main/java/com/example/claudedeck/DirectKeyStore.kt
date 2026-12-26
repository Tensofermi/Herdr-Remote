package com.example.claudedeck

import android.app.KeyguardManager
import android.content.Context
import android.os.Build
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyPermanentlyInvalidatedException
import android.security.keystore.KeyProperties
import android.security.keystore.UserNotAuthenticatedException
import android.util.AtomicFile
import android.util.Base64
import androidx.annotation.Keep
import java.io.File
import java.security.KeyStore
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.UUID
import javax.crypto.AEADBadTagException
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec
import org.json.JSONObject

/** Native Rust calls these methods by name via JNI, never via addJavascriptInterface. */
@Keep
internal class DirectKeyStore(context: Context) {
  private val legacy = context.getSharedPreferences("direct_ssh_v1", Context.MODE_PRIVATE)
  private val file = AtomicFile(File(context.noBackupFilesDir, "direct_ssh_v2.json"))
  private val keyguard = context.getSystemService(KeyguardManager::class.java)

  companion object {
    private const val LEGACY_ALIAS = "claudedeck.direct.ssh.v1"
    private const val PREFIX = "claudedeck.direct.ssh.v2."
    private const val STORE = "AndroidKeyStore"
    private const val TRANSFORM = "AES/GCM/NoPadding"
    private const val IV_BYTES = 12
    private val lock = Any() // includes overlapping activity lifetimes
  }

  private data class Record(val alias: String, val pub: String, val wrapped: String, val previous: String)
  private class Damaged : Exception()

  // Do not rewrite an existing phone key on upgrade. A damaged newer record
  // must never silently fall back to a different identity.
  private fun read(): Record? {
    if (file.baseFile.exists() || File(file.baseFile.path + ".bak").exists()) {
      val json = JSONObject(String(file.readFully(), Charsets.UTF_8))
      val alias = json.getString("alias")
      check(alias.startsWith(PREFIX))
      return Record(alias, json.getString("public"), json.getString("wrapped"), json.getString("previous"))
    }
    if (!legacy.contains("public") && !legacy.contains("wrapped")) return null
    return Record(LEGACY_ALIAS, legacy.getString("public", "").orEmpty(), legacy.getString("wrapped", "").orEmpty(), "")
  }

  private fun newKey(alias: String): SecretKey {
    val spec = KeyGenParameterSpec.Builder(alias, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
      .setKeySize(256)
      .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
      .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
      .build()
    return KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, STORE).run {
      init(spec)
      generateKey()
    }
  }

  private fun decrypt(record: Record): ByteArray {
    val wrapped = try { Base64.decode(record.wrapped, Base64.NO_WRAP) }
      catch (_: IllegalArgumentException) { throw Damaged() }
    if (wrapped.size <= IV_BYTES + 16) throw Damaged()
    val store = KeyStore.getInstance(STORE).apply { load(null) }
    if (!store.containsAlias(record.alias)) throw Damaged()
    val key = store.getKey(record.alias, null) as SecretKey
    val cipher = Cipher.getInstance(TRANSFORM)
    cipher.init(Cipher.DECRYPT_MODE, key, GCMParameterSpec(128, wrapped, 0, IV_BYTES))
    cipher.updateAAD(record.pub.toByteArray())
    return cipher.doFinal(wrapped, IV_BYTES, wrapped.size - IV_BYTES)
  }

  fun publicKey(): String = synchronized(lock) { read()?.pub.orEmpty() }
  fun previousPublicKey(): String = synchronized(lock) { read()?.previous.orEmpty() }

  fun keyComment(): String {
    val model = Build.MODEL.replace(Regex("[^A-Za-z0-9._-]+"), "-").take(32).trim('-')
    val date = SimpleDateFormat("yyyy-MM-dd", Locale.ROOT).format(Date())
    return "herdr-android-${model.ifEmpty { "phone" }}-$date"
  }

  // This store instance belongs to one native JNI call. Never hold the record
  // lock while the user is responding, so cancellation and status checks work.
  private var failure = ""
  fun loginError(): String = failure.ifEmpty { "请解锁手机并检查设备密钥" }
  fun cancelLogin(generation: Long) = SshDeviceAuth.close(generation)

  fun readForLogin(generation: Long, target: String): ByteArray? {
    failure = SshDeviceAuth.authorize(generation, target)
    if (failure.isNotEmpty()) return null
    // Rust clears this array immediately after copying it.
    return synchronized(lock) {
      if (keyguard?.isDeviceSecure != true || keyguard.isDeviceLocked) return null
      decrypt(read() ?: return null)
    }
  }

  // Only confirmed invalidation allows manual replacement. A locked phone,
  // Keystore service error or I/O failure is never a reason to rotate keys.
  private fun state(record: Record?): String {
    if (record == null) return "empty"
    if (record.pub.isBlank()) return "unavailable"
    if (keyguard?.isDeviceLocked == true) return "locked"
    return try {
      decrypt(record).fill(0)
      "ready"
    } catch (_: UserNotAuthenticatedException) { "locked" }
      catch (_: KeyPermanentlyInvalidatedException) { "invalid" }
      catch (_: AEADBadTagException) { "invalid" }
      catch (_: Damaged) { "invalid" }
      catch (_: Exception) { "unavailable" }
  }

  fun keyState(): String = synchronized(lock) { state(read()) }

  fun storeGenerated(oldPublic: String, bytes: ByteArray, publicKey: String): String = synchronized(lock) {
    try {
      if (keyguard?.isDeviceLocked == true) return "请解锁手机后再生成密钥"
      val old = read()
      if (oldPublic.isEmpty()) {
        if (old != null) return "本机已有密钥，已保留原密钥"
      } else {
        if (old == null || old.pub != oldPublic || state(old) != "invalid")
          return "原密钥状态已变化，请重新检查"
        if (publicKey.trim() == old.pub) return "新旧公钥不能相同"
      }
      publish(bytes, publicKey, oldPublic)
    } finally {
      bytes.fill(0)
    }
  }

  private fun publish(bytes: ByteArray, publicKey: String, previous: String): String {
    val pub = publicKey.trim()
    if (pub.length !in 64..1024 || !pub.startsWith("ssh-ed25519 ") || pub.any { it.isISOControl() } ||
        bytes.size !in 200..8192) return "SSH 密钥格式无效"

    // Verify a fresh alias through a separate KeyStore lookup before publishing
    // the new identity. AtomicFile retains the old record if the write fails.
    val alias = PREFIX + UUID.randomUUID()
    val record = run {
      val cipher = Cipher.getInstance(TRANSFORM)
      cipher.init(Cipher.ENCRYPT_MODE, newKey(alias))
      cipher.updateAAD(pub.toByteArray())
      val ciphertext = cipher.doFinal(bytes)
      val iv = cipher.iv
      check(iv.size == IV_BYTES)
      val result = Record(alias, pub, Base64.encodeToString(iv + ciphertext, Base64.NO_WRAP), previous)
      val checkBytes = decrypt(result)
      try { check(checkBytes.contentEquals(bytes)) } finally { checkBytes.fill(0) }
      result
    }
    val json = JSONObject().put("alias", alias).put("public", pub)
      .put("wrapped", record.wrapped).put("previous", previous)
    val output = file.startWrite()
    try {
      output.write(json.toString().toByteArray())
      output.fd.sync()
      file.finishWrite(output)
    } catch (e: Exception) {
      file.failWrite(output)
      throw e
    }
    return if (read() == record) "" else "保存密钥失败，请检查设备可用存储空间"
  }
}
