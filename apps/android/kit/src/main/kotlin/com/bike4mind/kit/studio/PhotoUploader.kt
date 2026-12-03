package com.bike4mind.kit.studio

import com.bike4mind.kit.capture.CaptureApi
import com.bike4mind.kit.capture.RemoteFileStatus
import com.bike4mind.kit.media.MediaApi
import com.bike4mind.kit.media.MediaError
import com.bike4mind.kit.media.MediaItem
import java.io.File
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.delay

/** Why a photo did not become a usable Studio input. */
sealed interface PhotoUploadFailure {
    /** Refused by the safety scan. */
    data object Blocked : PhotoUploadFailure

    /** Still being scanned when the poll budget ran out. */
    data object NotReady : PhotoUploadFailure

    data class Load(val error: MediaError) : PhotoUploadFailure
}

class PhotoUploadException(val failure: PhotoUploadFailure) : Exception(failure.toString())

/**
 * Uploads a photo as a Files entry and returns it as an image Studio can attach, once the scan clears it. Twin of
 * apps/ios FrameUploader (B4MKit/Studio/FrameUploader.swift).
 */
class PhotoUploader(
    private val capture: CaptureApi,
    private val media: MediaApi,
    private val sleep: suspend (Long) -> Unit = { delay(it) },
    private val maximumPolls: Int = 20,
) {
    /** @throws PhotoUploadException */
    suspend fun upload(file: File, fileName: String, mimeType: String = "image/jpeg"): MediaItem {
        try {
            val ticket = capture.createUpload(fileName, mimeType, file.length())
            capture.upload(ticket, file, mimeType)
            waitUntilClean(ticket.fileId)
            return media.item(ticket.fileId)
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (failed: PhotoUploadException) {
            throw failed
        } catch (failed: Exception) {
            throw PhotoUploadException(PhotoUploadFailure.Load(MediaError.from(failed)))
        }
    }

    private suspend fun waitUntilClean(fileId: String) {
        repeat(maximumPolls) { attempt ->
            when (capture.fileStatus(fileId)) {
                RemoteFileStatus.CLEAN, RemoteFileStatus.UNSCANNED -> return
                RemoteFileStatus.BLOCKED -> throw PhotoUploadException(PhotoUploadFailure.Blocked)
                RemoteFileStatus.PENDING, RemoteFileStatus.SCANNING -> if (attempt < maximumPolls - 1) sleep(POLL_DELAY_MILLIS)
            }
        }
        throw PhotoUploadException(PhotoUploadFailure.NotReady)
    }

    private companion object {
        const val POLL_DELAY_MILLIS = 750L
    }
}
