package com.clauderemote.app.ui

import android.app.Activity
import android.content.ClipData
import android.content.Context
import android.content.Intent
import android.graphics.Bitmap
import android.widget.Toast
import androidx.core.content.FileProvider
import com.clauderemote.app.ChatImageState
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import java.io.File

private const val SHARE_DIR = "shared_images"
private const val MAX_SHARE_FILES = 12

/**
 * Opens Android's share sheet for an image from the session. The untouched
 * bytes the bridge sent are preferred so resolution and animation survive;
 * if that cached copy is gone, the decoded bitmap is written as a PNG instead.
 */
suspend fun shareChatImage(context: Context, image: ChatImageState.Ready) {
    val shared = withContext(Dispatchers.IO) {
        runCatching {
            val original = image.shareFile?.takeIf { it.isFile }
            val file = original ?: writeFallbackPng(context, image.bitmap)
            val mime = if (original != null) image.mime else "image/png"
            val uri = FileProvider.getUriForFile(context, "${context.packageName}.fileprovider", file)
            uri to mime
        }.getOrNull()
    }
    if (shared == null) {
        Toast.makeText(context, "Could not share image", Toast.LENGTH_SHORT).show()
        return
    }
    val (uri, mime) = shared
    val send = Intent(Intent.ACTION_SEND).apply {
        type = mime
        putExtra(Intent.EXTRA_STREAM, uri)
        clipData = ClipData.newUri(context.contentResolver, "Image", uri)
        addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
    }
    runCatching {
        val chooser = Intent.createChooser(send, "Share image").apply {
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        }
        if (context !is Activity) chooser.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        context.startActivity(chooser)
    }.onFailure {
        Toast.makeText(context, "Could not share image", Toast.LENGTH_SHORT).show()
    }
}

private fun writeFallbackPng(context: Context, bitmap: Bitmap): File {
    val dir = File(context.cacheDir, SHARE_DIR).apply { mkdirs() }
    val file = File(dir, "img-fallback-${System.currentTimeMillis()}.png")
    file.outputStream().use { out -> bitmap.compress(Bitmap.CompressFormat.PNG, 100, out) }
    dir.listFiles()
        ?.filter { it.isFile }
        ?.sortedByDescending { it.lastModified() }
        ?.drop(MAX_SHARE_FILES)
        ?.forEach { it.delete() }
    return file
}
