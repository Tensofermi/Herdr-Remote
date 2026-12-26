package com.example.claudedeck

import android.content.ContentResolver
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Matrix
import android.graphics.Paint
import android.media.ExifInterface
import android.net.Uri
import android.util.Base64
import java.io.ByteArrayOutputStream

/** Downsample before allocating pixels. Never decode all selected photos at once. */
internal object DirectPhoto {
  private const val EDGE = 2240
  private const val MAX_BYTES = 3 * 1024 * 1024

  fun jpeg(resolver: ContentResolver, uri: Uri): String {
    require(uri.scheme == ContentResolver.SCHEME_CONTENT)
    val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
    resolver.openInputStream(uri)?.use { BitmapFactory.decodeStream(it, null, bounds) }
    require(bounds.outWidth > 0 && bounds.outHeight > 0)
    val options = BitmapFactory.Options().apply { inSampleSize = 1 }
    val edge = maxOf(bounds.outWidth, bounds.outHeight)
    while (edge / options.inSampleSize > EDGE) options.inSampleSize *= 2

    val orientation = try {
      resolver.openInputStream(uri)?.use {
        ExifInterface(it).getAttributeInt(ExifInterface.TAG_ORIENTATION, 1)
      }
    } catch (_: Exception) { null }
    val src = requireNotNull(resolver.openInputStream(uri)?.use { BitmapFactory.decodeStream(it, null, options) })
    try {
      val photo = orient(src, orientation ?: 1)
      if (photo !== src) src.recycle()
      try { return compress(photo) } finally { if (photo !== src) photo.recycle() }
    } finally {
      if (!src.isRecycled) src.recycle()
    }
  }

  private fun compress(photo: Bitmap): String {
    val output = ByteArrayOutputStream()
    for (quality in intArrayOf(89, 76, 60, 45)) {
      output.reset()
      check(photo.compress(Bitmap.CompressFormat.JPEG, quality, output))
      if (output.size() <= MAX_BYTES) return Base64.encodeToString(output.toByteArray(), Base64.NO_WRAP)
    }
    error("Image too large")
  }

  private fun orient(src: Bitmap, orientation: Int): Bitmap {
    if (orientation !in 2..8 && !src.hasAlpha()) return src
    val w = src.width
    val h = src.height
    val swap = orientation in 5..8
    val dst = Bitmap.createBitmap(if (swap) h else w, if (swap) w else h, Bitmap.Config.ARGB_8888)
    val matrix = Matrix().apply {
      postTranslate(-w / 2f, -h / 2f)
      when (orientation) {
        2 -> postScale(-1f, 1f)
        3 -> postRotate(180f)
        4 -> postScale(1f, -1f)
        5 -> { postRotate(90f); postScale(-1f, 1f) }
        6 -> postRotate(90f)
        7 -> { postRotate(90f); postScale(1f, -1f) }
        8 -> postRotate(-90f)
      }
      postTranslate(dst.width / 2f, dst.height / 2f)
    }
    Canvas(dst).apply {
      drawColor(Color.WHITE)
      drawBitmap(src, matrix, Paint(Paint.FILTER_BITMAP_FLAG))
    }
    return dst
  }
}
