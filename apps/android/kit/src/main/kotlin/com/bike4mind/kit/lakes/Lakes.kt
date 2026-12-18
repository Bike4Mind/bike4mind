package com.bike4mind.kit.lakes

import com.bike4mind.kit.networking.ApiException
import java.time.Duration
import java.time.Instant
import java.util.concurrent.ConcurrentHashMap

/** One row of the lakes list. */
data class Lake(
    val id: String,
    val name: String,
    val builtIn: Boolean,
    val fileCount: Int,
    val totalSizeBytes: Long,
    val isPublic: Boolean,
    val canManage: Boolean,
)

/** A file in a lake. [createdAt] is null when the server sends none or one this build cannot parse. */
data class LakeFile(
    val id: String,
    val fileName: String,
    val mimeType: String,
    val fileSize: Long,
    val moderationStatus: String?,
    val ingestionStatus: String?,
    val createdAt: Instant?,
) {
    val kind: LakeFileKind
        get() = LakeFileKind.of(mimeType, fileName)
}

data class LakeFilePage(val items: List<LakeFile>, val nextCursor: String?)

/** A file with its signed URL. [url] is null until the file is downloadable (still being checked). */
data class LakeFileDownload(val file: LakeFile, val url: String?, val expiresAt: Instant?)

/** How the viewer shows a file. */
enum class LakeFileKind {
    MARKDOWN,
    TEXT,
    IMAGE,
    PDF,
    OTHER;

    companion object {
        fun of(mimeType: String, fileName: String): LakeFileKind {
            val mime = mimeType.substringBefore(';').trim().lowercase()
            val ext = fileName.substringAfterLast('.', "").lowercase()
            return when {
                mime == "text/markdown" || mime == "text/x-markdown" || ext == "md" || ext == "markdown" -> MARKDOWN
                mime == "application/pdf" || ext == "pdf" -> PDF
                // SVG is script-capable markup, not a bitmap; it is opened externally like any other type.
                mime == "image/svg+xml" -> OTHER
                mime.startsWith("image/") -> IMAGE
                mime.startsWith("text/") || mime == "application/json" -> TEXT
                ext in TEXT_EXTENSIONS -> TEXT
                else -> OTHER
            }
        }

        private val TEXT_EXTENSIONS = setOf("txt", "csv", "log", "json")
    }
}

/** What the lakes screens ask of the backend; [LakesWire] is the live one. */
interface LakesBackend {
    /** Every lake the caller can read, all pages in one call. */
    suspend fun listLakes(): List<Lake>

    suspend fun getLake(id: String): Lake

    suspend fun listFiles(lakeId: String, cursor: String?, limit: Int = PAGE_SIZE): LakeFilePage

    suspend fun download(lakeId: String, fileId: String): LakeFileDownload

    companion object {
        const val PAGE_SIZE = 50
    }
}

/** Why a load failed, for the screen to word; kept apart from strings so :kit stays resource-free. */
sealed interface LakeError {
    data object Offline : LakeError
    data object NotFound : LakeError
    data object RateLimited : LakeError

    /** The server answered, but with a body this build cannot read; retrying cannot help. */
    data object Unreadable : LakeError
    data class Server(val status: Int) : LakeError

    val isRetryable: Boolean
        get() = this != NotFound && this != Unreadable

    companion object {
        fun from(failure: Exception): LakeError = when (failure) {
            is ApiException -> when (failure.status) {
                403, 404 -> NotFound
                429 -> RateLimited
                else -> Server(failure.status)
            }
            is java.io.IOException -> Offline
            else -> Unreadable
        }
    }
}

sealed interface LakeDownloadResult {
    data class Ready(val file: LakeFile, val url: String) : LakeDownloadResult

    /** No URL yet: the upload is still being checked, so the viewer offers a retry. */
    data class StillProcessing(val file: LakeFile) : LakeDownloadResult
}

/**
 * Signed download URLs per file, reused until [EXPIRY_MARGIN] before they expire. A URL with no
 * known expiry, or no URL at all, is never cached.
 */
class LakeDownloads(private val backend: LakesBackend, private val now: () -> Instant = Instant::now) {
    private val cache = ConcurrentHashMap<Pair<String, String>, LakeFileDownload>()

    suspend fun resolve(lakeId: String, fileId: String): LakeDownloadResult {
        val key = lakeId to fileId
        val cached = cache[key]?.takeIf { it.isFresh() }
        val download = cached ?: backend.download(lakeId, fileId).also {
            if (it.url != null && it.expiresAt != null) cache[key] = it else cache.remove(key)
        }
        val url = download.url ?: return LakeDownloadResult.StillProcessing(download.file)
        return LakeDownloadResult.Ready(download.file, url)
    }

    /** Drops the cached URL, e.g. after storage refused it, so the next [resolve] fetches a new one. */
    fun invalidate(lakeId: String, fileId: String) {
        cache.remove(lakeId to fileId)
    }

    fun clear() = cache.clear()

    private fun LakeFileDownload.isFresh(): Boolean {
        val expiry = expiresAt ?: return false
        return expiry.isAfter(now().plus(EXPIRY_MARGIN))
    }

    companion object {
        val EXPIRY_MARGIN: Duration = Duration.ofSeconds(30)
    }
}
