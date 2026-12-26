package com.example.claudedeck

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.AtomicFile
import androidx.annotation.Keep
import java.io.File
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/** JNI only. The speech credential and SSH identity have separate keys and lifetimes. */
@Keep
internal class SpeechKeyStore(context: Context) {
  private val file = AtomicFile(File(context.noBackupFilesDir, "herdr-speech.bin"))

  companion object {
    private const val ALIAS = "herdr.deepseek.tts.v1"
    private const val STORE = "AndroidKeyStore"
    private const val TRANSFORM = "AES/GCM/NoPadding"
    private const val IV = 12
    private val lock = Any()
  }

  private fun store() = KeyStore.getInstance(STORE).apply { load(null) }

  private fun generate(): SecretKey {
    val spec = KeyGenParameterSpec.Builder(ALIAS, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
      .setKeySize(256)
      .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
      .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
      .build()
    return KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, STORE).run {
      init(spec)
      generateKey()
    }
  }

  fun read(): ByteArray? = synchronized(lock) {
    if (!file.baseFile.exists() && !File(file.baseFile.path + ".bak").exists()) return null
    val data = file.readFully()
    check(data.size in (IV + 17)..(IV + 16 + 1024))
    val cipher = Cipher.getInstance(TRANSFORM)
    cipher.init(Cipher.DECRYPT_MODE, store().getKey(ALIAS, null) as SecretKey, GCMParameterSpec(128, data, 0, IV))
    cipher.doFinal(data, IV, data.size - IV)
  }

  fun write(key: ByteArray) {
    try {
      synchronized(lock) {
        check(key.size in 1..1024)
        val secret = store().getKey(ALIAS, null) as SecretKey? ?: generate()
        val cipher = Cipher.getInstance(TRANSFORM)
        cipher.init(Cipher.ENCRYPT_MODE, secret)
        check(cipher.iv.size == IV)
        val bytes = cipher.iv + cipher.doFinal(key)
        val stream = file.startWrite()
        try {
          stream.write(bytes)
          stream.fd.sync()
          file.finishWrite(stream)
        } catch (e: Exception) {
          file.failWrite(stream)
          throw e
        }
      }
    } finally { key.fill(0) }
  }

  fun clear() {
    synchronized(lock) {
      store().deleteEntry(ALIAS)
      file.delete()
      check(!file.baseFile.exists())
    }
  }
}
