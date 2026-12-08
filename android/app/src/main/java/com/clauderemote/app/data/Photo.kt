package com.clauderemote.app.data

import android.content.Context
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.ImageDecoder
import android.net.Uri
import android.os.Build
import java.io.ByteArrayOutputStream

/**
 * Turns a photo picked from the system picker into bytes the bridge accepts.
 *
 * The bridge takes png, jpg, gif and webp, up to 8 MB decoded — but the
 * request body is sealed and base64 armoured twice, and the bridge caps that
 * body at 12 MB, so the image itself must stay well under [MAX_BYTES]. A
 * modern phone photo is often bigger and frequently HEIC, which the bridge
 * does not take at all; both cases are decoded and re-encoded as a JPEG whose
 * long edge is [MAX_EDGE], which is plenty for a session to read.
 */
object Photo {
    /**
     * The client-side ceiling. Base64 lifts 6 MB to 8 MB, the seal lifts that
     * to ~10.7 MB, and the bridge's 12 MB body cap still has room.
     */
    const val MAX_BYTES = 6_000_000
    private const val MAX_EDGE = 2048
    private const val JPEG_QUALITY = 85

    /** The bytes to upload, re-encoded only when they would not get through. */
    fun prepare(context: Context, uri: Uri): ByteArray {
        val raw = context.contentResolver.openInputStream(uri)?.use { it.readBytes() }
            ?: error("Could not read that photo")
        if (raw.size <= MAX_BYTES && extensionOf(raw) != null) return raw
        val bitmap = decode(context, uri, MAX_EDGE) ?: error("Could not read that photo")
        val out = ByteArrayOutputStream()
        bitmap.compress(Bitmap.CompressFormat.JPEG, JPEG_QUALITY, out)
        return out.toByteArray()
    }

    /** A small preview for the composer's attachment chip. */
    fun thumbnail(context: Context, uri: Uri, maxEdge: Int = 96): Bitmap? =
        decode(context, uri, maxEdge)

    private fun decode(context: Context, uri: Uri, maxEdge: Int): Bitmap? {
        // ImageDecoder applies the EXIF rotation itself and reads HEIC, which
        // covers every phone this app meets in practice (API 28+).
        if (Build.VERSION.SDK_INT >= 28) {
            return runCatching {
                val source = ImageDecoder.createSource(context.contentResolver, uri)
                val bitmap = ImageDecoder.decodeBitmap(source) { decoder, info, _ ->
                    // JPEG compression needs a software bitmap.
                    decoder.allocator = ImageDecoder.ALLOCATOR_SOFTWARE
                    var sample = 1
                    while (maxOf(info.size.width, info.size.height) / (sample * 2) >= maxEdge) {
                        sample *= 2
                    }
                    if (sample > 1) decoder.setTargetSampleSize(sample)
                }
                val longEdge = maxOf(bitmap.width, bitmap.height)
                if (longEdge > maxEdge) {
                    val scale = maxEdge.toFloat() / longEdge
                    Bitmap.createScaledBitmap(
                        bitmap,
                        (bitmap.width * scale).toInt().coerceAtLeast(1),
                        (bitmap.height * scale).toInt().coerceAtLeast(1),
                        true,
                    )
                } else {
                    bitmap
                }
            }.getOrNull()
        }
        // API 26–27 only: BitmapFactory, without EXIF rotation.
        val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
        context.contentResolver.openInputStream(uri)?.use {
            BitmapFactory.decodeStream(it, null, bounds)
        }
        if (bounds.outWidth <= 0 || bounds.outHeight <= 0) return null
        var sample = 1
        while (maxOf(bounds.outWidth, bounds.outHeight) / (sample * 2) >= maxEdge) sample *= 2
        return context.contentResolver.openInputStream(uri)?.use {
            BitmapFactory.decodeStream(it, null, BitmapFactory.Options().apply { inSampleSize = sample })
        }
    }

    /** The bridge decides by magic bytes; this mirrors just those four. */
    private fun extensionOf(bytes: ByteArray): String? = when {
        bytes.size >= 4 &&
            bytes[0] == 0x89.toByte() && bytes[1] == 0x50.toByte() &&
            bytes[2] == 0x4E.toByte() && bytes[3] == 0x47.toByte() -> "png"
        bytes.size >= 3 &&
            bytes[0] == 0xFF.toByte() && bytes[1] == 0xD8.toByte() &&
            bytes[2] == 0xFF.toByte() -> "jpg"
        bytes.size >= 6 &&
            (String(bytes, 0, 6, Charsets.US_ASCII) == "GIF87a" ||
                String(bytes, 0, 6, Charsets.US_ASCII) == "GIF89a") -> "gif"
        bytes.size >= 12 &&
            String(bytes, 0, 4, Charsets.US_ASCII) == "RIFF" &&
            String(bytes, 8, 4, Charsets.US_ASCII) == "WEBP" -> "webp"
        else -> null
    }
}
