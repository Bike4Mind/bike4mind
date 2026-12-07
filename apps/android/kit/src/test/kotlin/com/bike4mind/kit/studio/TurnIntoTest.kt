package com.bike4mind.kit.studio

import com.bike4mind.kit.capture.CaptureApi
import com.bike4mind.kit.capture.RemoteFileStatus
import com.bike4mind.kit.capture.SentTurnLookup
import com.bike4mind.kit.capture.UploadTicket
import com.bike4mind.kit.media.FileLineage
import com.bike4mind.kit.media.MediaApi
import com.bike4mind.kit.media.MediaError
import com.bike4mind.kit.media.MediaItem
import com.bike4mind.kit.media.MediaKind
import com.bike4mind.kit.media.MediaPage
import com.bike4mind.kit.networking.ApiException
import java.io.File
import java.time.Instant
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.test.runTest

class TurnIntoTest {
    private fun item(id: String, kind: MediaKind = MediaKind.IMAGE, prompt: String? = "a red bicycle") =
        MediaItem(id, kind, "$id.png", "image/png", Instant.EPOCH, prompt = prompt)

    private val bike = item("bike")
    private val wall = item("wall")
    private val style = StudioInput(VideoInputRole.STYLE, item("style"))

    @Test
    fun onlyImagesOfferTurnInto() {
        assertEquals(TurnIntoAction.entries, TurnInto.actions(bike))
        assertEquals(emptyList(), TurnInto.actions(item("v", MediaKind.VIDEO)))
        assertNull(TurnInto.seed(TurnIntoAction.ANIMATE, item("v", MediaKind.VIDEO)))
    }

    @Test
    fun animateStartsAVideoFromTheImageWithItsPrompt() {
        val seed = TurnInto.seed(TurnIntoAction.ANIMATE, bike, current = listOf(StudioInput(VideoInputRole.FIRST_FRAME, wall), style))
        assertEquals(StudioSeed(GenerationKind.VIDEO, "a red bicycle", listOf(StudioInput(VideoInputRole.FIRST_FRAME, bike), style)), seed)
    }

    @Test
    fun arriveAtKeepsTheAttachedStartFrame() {
        val start = StudioInput(VideoInputRole.FIRST_FRAME, wall)
        val seed = TurnInto.seed(TurnIntoAction.ARRIVE_AT, bike, current = listOf(start, StudioInput(VideoInputRole.LAST_FRAME, item("old"))))
        assertEquals(listOf(start, StudioInput(VideoInputRole.LAST_FRAME, bike)), seed?.inputs)
    }

    @Test
    fun morphNeedsADifferentSecondImage() {
        assertNull(TurnInto.seed(TurnIntoAction.MORPH, bike))
        assertNull(TurnInto.seed(TurnIntoAction.MORPH, bike, secondImage = bike))
        assertNull(TurnInto.seed(TurnIntoAction.MORPH, bike, secondImage = item("v", MediaKind.VIDEO)))
        val seed = TurnInto.seed(TurnIntoAction.MORPH, bike, secondImage = wall)
        assertEquals(listOf(StudioInput(VideoInputRole.FIRST_FRAME, bike), StudioInput(VideoInputRole.LAST_FRAME, wall)), seed?.inputs)
    }

    private fun video(modes: List<String>, roles: Map<String, Int> = emptyMap()) =
        GenerationModel("m", "M", ModelCapabilities.Video(modes = modes, inputRoles = roles))

    @Test
    fun aModelMustTakeEveryAttachedRoleAndCount() {
        val textOnly = video(listOf("text_to_video"))
        val oneFrame = video(listOf("text_to_video", "image_to_video"), mapOf("first_frame" to 1))
        val keyframes = video(listOf("image_to_video"), mapOf("first_frame" to 1, "last_frame" to 1))
        val start = listOf(StudioInput(VideoInputRole.FIRST_FRAME, bike))
        val both = start + StudioInput(VideoInputRole.LAST_FRAME, wall)

        assertTrue(VideoInputs.accepts(textOnly, emptyList()))
        assertFalse(VideoInputs.accepts(keyframes, emptyList()), "an image-only model needs an image")
        assertFalse(VideoInputs.accepts(textOnly, start))
        assertTrue(VideoInputs.accepts(oneFrame, start))
        assertFalse(VideoInputs.accepts(oneFrame, both))
        assertTrue(VideoInputs.accepts(keyframes, both))
        assertFalse(VideoInputs.accepts(keyframes, both + StudioInput(VideoInputRole.FIRST_FRAME, item("third"))), "over the role's max")
    }
}

class PhotoUploaderTest {
    private class FakeCapture(vararg statuses: RemoteFileStatus) : CaptureApi {
        val statuses = ArrayDeque(statuses.toList())
        val uploaded = mutableListOf<String>()
        override suspend fun createUpload(fileName: String, mimeType: String, byteCount: Long) = UploadTicket("f1", "https://storage.example.test/put", null)
        override suspend fun upload(ticket: UploadTicket, file: File, mimeType: String) {
            uploaded += ticket.fileId
        }
        override suspend fun fileStatus(fileId: String) = if (statuses.size > 1) statuses.removeFirst() else statuses.first()
        override suspend fun findSentTurn(sessionId: String, message: String): SentTurnLookup = error("unused")
    }

    private class FakeMedia(val item: () -> MediaItem) : MediaApi {
        override suspend fun list(kind: MediaKind?, page: Int, limit: Int): MediaPage = error("unused")
        override suspend fun item(id: String) = item()
        override suspend fun lineage(id: String): FileLineage = error("unused")
    }

    private val photo = MediaItem("f1", MediaKind.IMAGE, "Photo.jpg", "image/jpeg", Instant.EPOCH)
    private val file = File.createTempFile("photo", ".jpg").apply { deleteOnExit() }

    @Test
    fun aPhotoIsUsableOnceTheScanClearsIt() = runTest {
        val capture = FakeCapture(RemoteFileStatus.PENDING, RemoteFileStatus.SCANNING, RemoteFileStatus.CLEAN)
        val sleeps = mutableListOf<Long>()
        val item = PhotoUploader(capture, FakeMedia { photo }, sleep = { sleeps += it }).upload(file, "Photo.jpg")

        assertEquals(photo, item)
        assertEquals(listOf("f1"), capture.uploaded)
        assertEquals(2, sleeps.size)
    }

    @Test
    fun aBlockedOrSlowScanSaysSo() = runTest {
        val blocked = assertFailsWith<PhotoUploadException> {
            PhotoUploader(FakeCapture(RemoteFileStatus.BLOCKED), FakeMedia { photo }, sleep = {}).upload(file, "Photo.jpg")
        }
        assertEquals(PhotoUploadFailure.Blocked, blocked.failure)
        val slow = assertFailsWith<PhotoUploadException> {
            PhotoUploader(FakeCapture(RemoteFileStatus.SCANNING), FakeMedia { photo }, sleep = {}, maximumPolls = 3).upload(file, "Photo.jpg")
        }
        assertEquals(PhotoUploadFailure.NotReady, slow.failure)
    }

    @Test
    fun aFailedCallIsAMediaError() = runTest {
        val failed = assertFailsWith<PhotoUploadException> {
            PhotoUploader(FakeCapture(RemoteFileStatus.CLEAN), FakeMedia { throw ApiException(404) }, sleep = {}).upload(file, "Photo.jpg")
        }
        assertEquals(PhotoUploadFailure.Load(MediaError.NotFound), failed.failure)
    }
}
