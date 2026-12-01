package com.bike4mind.kit.media

import com.bike4mind.kit.networking.UpgradeRequiredException
import java.io.File
import java.io.IOException
import java.time.Instant
import java.util.UUID
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch

/** Where an exported file goes: the share sheet, the device gallery (MediaStore), or a folder the user picks. */
enum class MediaDestination { SHARE, GALLERY, FOLDER }

/** Storage refused a presigned URL; 401/403 usually means it lapsed. */
class StorageHttpException(val status: Int) : IOException("Storage answered HTTP $status")

/** A local copy of a gallery item, named for the user. */
data class ExportedFile(val file: File, val name: String, val mimeType: String, val kind: MediaKind)

/** Why an export did not finish; worded by the screen. */
sealed interface MediaExportError {
    /** The file has no downloadable URL yet (still being processed). */
    data object NotAvailable : MediaExportError

    /** The device is full. */
    data object NoSpace : MediaExportError

    /** The gallery or the chosen folder refused the file. */
    data object WriteFailed : MediaExportError

    /** Fetching the file failed. */
    data class Load(val error: MediaError) : MediaExportError

    val isRetryable: Boolean
        get() = when (this) {
            NotAvailable, NoSpace, WriteFailed -> true
            is Load -> error.isRetryable
        }
}

/**
 * Downloads a gallery item's bytes to [directory], so the share sheet and the gallery receive the file itself
 * rather than a signed link that expires. Twin of apps/ios B4MKit/Media/MediaExporter.swift. [download] streams a
 * presigned URL into a file and throws [StorageHttpException] for a non-2xx answer.
 */
class MediaExporter(
    private val api: MediaApi,
    private val download: suspend (url: String, target: File) -> Unit,
    private val directory: File,
    private val now: () -> Instant = Instant::now,
) {
    /** A lapsed URL is refetched first; one refused by storage (it lapsed in flight) is refetched once more. */
    suspend fun export(item: MediaItem): ExportedFile {
        var current = if (item.isUrlUsable(now())) item else api.item(item.id)
        val target = prepareTarget(fileName(current))
        try {
            download(current.url ?: throw ExportException(MediaExportError.NotAvailable), target)
        } catch (refused: StorageHttpException) {
            if (refused.status != 401 && refused.status != 403) throw refused
            current = api.item(item.id)
            download(current.url ?: throw ExportException(MediaExportError.NotAvailable), target)
        }
        return ExportedFile(target, target.name, current.mimeType, current.kind)
    }

    /**
     * Clears earlier exports first: a share target may still be reading the previous file after the hand-off, so
     * it is only safe to drop once the next export starts.
     */
    private fun prepareTarget(name: String): File {
        directory.deleteRecursively()
        val folder = File(directory, UUID.randomUUID().toString())
        if (!folder.mkdirs()) throw IOException("Could not create $folder")
        return File(folder, name)
    }

    companion object {
        /** The stored name when it has an extension, else one from the MIME type; path separators are dropped. */
        fun fileName(item: MediaItem): String {
            val cleaned = item.fileName.replace('/', '-').replace('\\', '-').trim().trimEnd('.')
            val base = cleaned.ifEmpty { item.kind.wire }
            if (base.substringAfterLast('.', "").isNotEmpty()) return base
            return "$base.${extension(item.mimeType, item.kind)}"
        }

        fun extension(mimeType: String, kind: MediaKind): String = when (mimeType.lowercase()) {
            "image/png" -> "png"
            "image/jpeg", "image/jpg" -> "jpg"
            "image/webp" -> "webp"
            "image/heic" -> "heic"
            "video/mp4" -> "mp4"
            "video/quicktime" -> "mov"
            "audio/mpeg", "audio/mp3" -> "mp3"
            "audio/wav", "audio/x-wav" -> "wav"
            "audio/mp4", "audio/m4a" -> "m4a"
            else -> when (kind) {
                MediaKind.IMAGE -> "png"
                MediaKind.VIDEO -> "mp4"
                MediaKind.AUDIO -> "mp3"
            }
        }
    }
}

internal class ExportException(val error: MediaExportError) : Exception()

sealed interface MediaExportState {
    data object Idle : MediaExportState
    data class Preparing(val destination: MediaDestination) : MediaExportState

    /** A file ready for the share sheet ([MediaDestination.SHARE]) or the folder picker ([MediaDestination.FOLDER]). */
    data class Ready(val destination: MediaDestination, val file: ExportedFile) : MediaExportState
    data class Finished(val destination: MediaDestination, val kind: MediaKind) : MediaExportState
    data class Failed(val destination: MediaDestination, val error: MediaExportError) : MediaExportState
}

/**
 * Drives Share and Save on one gallery item: prepares the local file, then saves it to the gallery itself or hands
 * it to the screen for the share sheet or the folder picker. Twin of apps/ios MediaExportViewModel. [saveToGallery]
 * and the [copyTo] writer throw [IOException] when the target refuses the file.
 */
class MediaExportController(
    private val exporter: MediaExporter,
    private val saveToGallery: suspend (ExportedFile) -> Unit,
    private val scope: CoroutineScope,
) {
    private val mutableState = MutableStateFlow<MediaExportState>(MediaExportState.Idle)
    val state: StateFlow<MediaExportState> = mutableState.asStateFlow()

    private var job: Job? = null

    val isBusy: Boolean get() = state.value is MediaExportState.Preparing

    fun start(destination: MediaDestination, item: MediaItem) {
        if (isBusy) return
        mutableState.value = MediaExportState.Preparing(destination)
        job = scope.launch {
            mutableState.value = run(destination) {
                val file = exporter.export(item)
                if (destination == MediaDestination.GALLERY) {
                    saveToGallery(file)
                    MediaExportState.Finished(destination, file.kind)
                } else {
                    MediaExportState.Ready(destination, file)
                }
            }
        }
    }

    /** The folder picker returned a target: [write] copies the prepared file into it. */
    fun copyTo(write: suspend (File) -> Unit) {
        val ready = state.value as? MediaExportState.Ready ?: return
        mutableState.value = MediaExportState.Preparing(ready.destination)
        job = scope.launch {
            mutableState.value = run(ready.destination) {
                write(ready.file.file)
                MediaExportState.Finished(ready.destination, ready.file.kind)
            }
        }
    }

    /** Clears a handed-off, finished or failed state (or a picker the user cancelled) so an action can run again. */
    fun reset() {
        job?.cancel()
        mutableState.value = MediaExportState.Idle
    }

    private suspend fun run(destination: MediaDestination, block: suspend () -> MediaExportState): MediaExportState =
        try {
            block()
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (upgrade: UpgradeRequiredException) {
            MediaExportState.Idle
        } catch (failure: Exception) {
            MediaExportState.Failed(destination, errorFor(failure))
        }

    companion object {
        internal fun errorFor(failure: Exception): MediaExportError = when {
            failure is ExportException -> failure.error
            failure is StorageHttpException -> MediaExportError.Load(MediaError.Server(failure.status))
            failure is IOException && failure.isNoSpace() -> MediaExportError.NoSpace
            failure is WriteException -> MediaExportError.WriteFailed
            else -> MediaExportError.Load(MediaError.from(failure))
        }

        private fun Throwable.isNoSpace(): Boolean =
            generateSequence(this) { it.cause }.any { it.message?.contains("ENOSPC") == true || it.message?.contains("No space left") == true }
    }
}

/** Thrown by a gallery or folder writer when the target refuses the file, as opposed to a failed download. */
class WriteException(cause: Throwable? = null) : IOException("The target refused the file", cause)
