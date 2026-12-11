package com.bike4mind.app.lakes

import java.io.ByteArrayOutputStream
import java.io.File
import java.io.InputStream
import java.util.UUID

/**
 * Lake files the viewer downloads to draw (PDF) or to hand to another app, under cacheDir/lakes, which
 * res/xml/capture_paths.xml exposes to the FileProvider. Names come from the file id and a sanitized extension,
 * never from the server's file name, so nothing can land outside [directory].
 */
class LakeTempFiles(cacheDir: File) {
    val directory = File(cacheDir, "lakes")

    /** A fresh path per open, so a viewer still writing never shares a file with the next one. */
    @Synchronized
    fun newFile(fileId: String, fileName: String): File {
        sweepLeftovers()
        directory.mkdirs()
        val id = fileId.filter { it.isLetterOrDigit() || it == '-' || it == '_' }.take(64).ifEmpty { "file" }
        val nonce = UUID.randomUUID().toString().take(8)
        return File(directory, "$id-$nonce.${extension(fileName)}")
    }

    private var leftoversSwept = false

    @Synchronized
    fun clear() {
        directory.listFiles()?.forEach { it.deleteRecursively() }
    }

    /** Files a dead process left behind: runs once per process, before the first [newFile], so never deletes one of ours. */
    @Synchronized
    fun sweepLeftovers() {
        if (leftoversSwept) return
        leftoversSwept = true
        clear()
    }

    companion object {
        const val TEXT_LIMIT_BYTES = 1024 * 1024

        fun extension(fileName: String): String {
            val ext = fileName.substringAfterLast('.', "").lowercase()
            return if (EXTENSION.matches(ext)) ext else "bin"
        }

        /** Up to [limit] bytes of [input] as UTF-8, and whether more was left unread; the rest is never read. */
        fun readTextCapped(input: InputStream, limit: Int = TEXT_LIMIT_BYTES): Pair<String, Boolean> {
            val out = ByteArrayOutputStream()
            val buffer = ByteArray(8 * 1024)
            while (out.size() < limit) {
                val read = input.read(buffer, 0, minOf(buffer.size, limit - out.size()))
                if (read < 0) break
                out.write(buffer, 0, read)
            }
            return out.toString(Charsets.UTF_8.name()) to (input.read() >= 0)
        }

        private val EXTENSION = Regex("[a-z0-9]{1,8}")
    }
}
