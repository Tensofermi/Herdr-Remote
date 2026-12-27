package com.example.claudedeck

import java.nio.file.Files
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assume.assumeTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

class UpdateInstallerTest {
  @get:Rule val cache = TemporaryFolder()
  private val nonce = "0123456789abcdef".repeat(2)
  private val name = "Herdr-Remote-1.2.3-arm64.apk"

  @Test fun onlyPrivateVersionedReleaseApk() {
    val folder = cache.newFolder("herdr-updates", nonce)
    val apk = folder.resolve(name)
    assertNull(updateApkVersion(cache.root, apk))
    apk.createNewFile()
    assertEquals("1.2.3", updateApkVersion(cache.root, apk))
    assertNull(updateApkVersion(cache.root, cache.newFile(name)))
    assertNull(updateApkVersion(cache.root, folder.resolve("../$nonce/$name")))
    assertNull(updateApkVersion(cache.root, apk.copyTo(folder.resolve("other.apk"))))
    assertNull(updateApkVersion(cache.root, apk.copyTo(folder.resolve("Herdr-Remote-1.2.3-arm64-ci.apk"))))
    assertNull(updateApkVersion(cache.root, apk.copyTo(cache.root.resolve("herdr-updates/other/$name"))))
  }

  @Test fun rejectLinkOutsideUpdates() {
    val link = cache.newFolder("herdr-updates", nonce).resolve(name)
    val other = cache.newFile(name)
    assumeTrue(runCatching { Files.createSymbolicLink(link.toPath(), other.toPath()) }.isSuccess)
    assertNull(updateApkVersion(cache.root, link))
  }
}
