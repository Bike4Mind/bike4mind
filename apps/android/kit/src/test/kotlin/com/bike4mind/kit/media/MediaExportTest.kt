package com.bike4mind.kit.media

import java.io.File
import java.io.IOException
import java.nio.file.Files
import java.time.Instant
import kotlin.test.AfterTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertIs
import kotlin.test.assertTrue
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest

class MediaExportTest {
    private val now = Instant.parse("2026-11-20T10:00:00Z")
    private val directory: File = Files.createTempDirectory("exports").toFile()

    @AfterTest
    fun cleanUp() {
        directory.deleteRecursively()
    }

    private fun item(
        id: String = "img1",
        kind: MediaKind = MediaKind.IMAGE,
        fileName: String = "fox.png",
        mimeType: String = "image/png",
        url: String? = "https://cdn.example.test/$id?sig=fresh",
        expiresAt: Instant? = now.plusSeconds(3_600),
    ) = MediaItem(id, kind, fileName, mimeType, now, url = url, urlExpiresAt = expiresAt)

    /** Writes the URL into the target, or fails as [failures] says for that URL. */
    private class FakeStorage {
        val failures = mutableMapOf<String, Exception>()
        val requested = mutableListOf<String>()

        suspend fun download(url: String, target: File) {
            requested += url
            failures[url]?.let { throw it }
            target.writeText(url)
        }
    }

    private fun exporter(api: FakeMediaApi, storage: FakeStorage) =
        MediaExporter(api, storage::download, directory, now = { now })

    @Test
    fun namesTheFileForTheUser() {
        assertEquals("fox.png", MediaExporter.fileName(item()))
        assertEquals("a-b-c.mp4", MediaExporter.fileName(item(fileName = "a/b\\c", kind = MediaKind.VIDEO, mimeType = "video/mp4")))
        assertEquals("audio.mp3", MediaExporter.fileName(item(fileName = " ", kind = MediaKind.AUDIO, mimeType = "audio/mpeg")))
        assertEquals("clip.mov", MediaExporter.fileName(item(fileName = "clip", kind = MediaKind.VIDEO, mimeType = "video/quicktime")))
        assertEquals("song.m4a", MediaExporter.fileName(item(fileName = "song.", kind = MediaKind.AUDIO, mimeType = "audio/m4a")))
        assertEquals("art.png", MediaExporter.fileName(item(fileName = "art", mimeType = "image/x-unknown")))
    }

    @Test
    fun downloadsAUsableUrlWithoutRefetching() = runTest {
        val api = FakeMediaApi()
        val storage = FakeStorage()
        val exported = exporter(api, storage).export(item())

        assertEquals("fox.png", exported.name)
        assertEquals("image/png", exported.mimeType)
        assertEquals("https://cdn.example.test/img1?sig=fresh", exported.file.readText())
        assertTrue(api.itemCalls.isEmpty())
    }

    @Test
    fun aLapsedUrlIsRefetchedFirst() = runTest {
        val api = FakeMediaApi().apply { items["img1"] = ArrayDeque(listOf(item(url = "https://cdn.example.test/new"))) }
        val storage = FakeStorage()
        exporter(api, storage).export(item(expiresAt = now.plusSeconds(10)))

        assertEquals(listOf("img1"), api.itemCalls)
        assertEquals(listOf("https://cdn.example.test/new"), storage.requested)
    }

    @Test
    fun aUrlStorageRefusesIsRefetchedOnce() = runTest {
        val stale = "https://cdn.example.test/img1?sig=fresh"
        val api = FakeMediaApi().apply { items["img1"] = ArrayDeque(listOf(item(url = "https://cdn.example.test/again"))) }
        val storage = FakeStorage().apply { failures[stale] = StorageHttpException(403) }
        val exported = exporter(api, storage).export(item())

        assertEquals(listOf(stale, "https://cdn.example.test/again"), storage.requested)
        assertEquals("https://cdn.example.test/again", exported.file.readText())
    }

    @Test
    fun aServerErrorFromStorageIsNotRetried() = runTest {
        val api = FakeMediaApi()
        val storage = FakeStorage().apply { failures["https://cdn.example.test/img1?sig=fresh"] = StorageHttpException(500) }
        val failure = runCatching { exporter(api, storage).export(item()) }.exceptionOrNull()

        assertIs<StorageHttpException>(failure)
        assertTrue(api.itemCalls.isEmpty())
    }

    @Test
    fun aNewExportClearsTheLastOne() = runTest {
        val exporter = exporter(FakeMediaApi(), FakeStorage())
        val first = exporter.export(item())
        val second = exporter.export(item(id = "img2"))

        assertFalse(first.file.exists())
        assertTrue(second.file.exists())
    }

    private fun TestScope.controller(
        api: FakeMediaApi = FakeMediaApi(),
        storage: FakeStorage = FakeStorage(),
        saveToGallery: suspend (ExportedFile) -> Unit = {},
    ) = MediaExportController(exporter(api, storage), saveToGallery, backgroundScope)

    @Test
    fun shareAndFolderHandTheFileToTheScreen() = runTest {
        for (destination in listOf(MediaDestination.SHARE, MediaDestination.FOLDER)) {
            val controller = controller()
            controller.start(destination, item())
            assertEquals(MediaExportState.Preparing(destination), controller.state.value)
            runCurrent()

            val ready = assertIs<MediaExportState.Ready>(controller.state.value)
            assertEquals(destination, ready.destination)
            assertEquals("fox.png", ready.file.name)
        }
    }

    @Test
    fun galleryIsSavedHere() = runTest {
        val saved = mutableListOf<String>()
        val controller = controller(saveToGallery = { saved += it.name })
        controller.start(MediaDestination.GALLERY, item())
        runCurrent()

        assertEquals(MediaExportState.Finished(MediaDestination.GALLERY, MediaKind.IMAGE), controller.state.value)
        assertEquals(listOf("fox.png"), saved)
    }

    @Test
    fun aFolderCopyFinishesOrFailsInPlace() = runTest {
        val controller = controller()
        controller.start(MediaDestination.FOLDER, item())
        runCurrent()
        val copied = mutableListOf<String>()
        controller.copyTo { copied += it.readText() }
        runCurrent()
        assertEquals(MediaExportState.Finished(MediaDestination.FOLDER, MediaKind.IMAGE), controller.state.value)
        assertEquals(1, copied.size)

        controller.start(MediaDestination.FOLDER, item())
        runCurrent()
        controller.copyTo { throw WriteException(IOException("write failed: ENOSPC (No space left on device)")) }
        runCurrent()
        assertEquals(MediaExportState.Failed(MediaDestination.FOLDER, MediaExportError.NoSpace), controller.state.value)

        controller.start(MediaDestination.FOLDER, item())
        runCurrent()
        controller.copyTo { throw WriteException() }
        runCurrent()
        assertEquals(MediaExportState.Failed(MediaDestination.FOLDER, MediaExportError.WriteFailed), controller.state.value)
    }

    @Test
    fun failuresAreWordedByKind() = runTest {
        val offline = controller(storage = FakeStorage().apply { failures["https://cdn.example.test/img1?sig=fresh"] = IOException("offline") })
        offline.start(MediaDestination.SHARE, item())
        runCurrent()
        assertEquals(MediaExportState.Failed(MediaDestination.SHARE, MediaExportError.Load(MediaError.Offline)), offline.state.value)

        val processing = controller(api = FakeMediaApi().apply { items["img1"] = ArrayDeque(listOf(item(url = null))) })
        processing.start(MediaDestination.SHARE, item(url = null))
        runCurrent()
        val failed = assertIs<MediaExportState.Failed>(processing.state.value)
        assertEquals(MediaExportError.NotAvailable, failed.error)
        assertTrue(failed.error.isRetryable)

        val gallery = controller(saveToGallery = { throw WriteException() })
        gallery.start(MediaDestination.GALLERY, item())
        runCurrent()
        assertEquals(MediaExportState.Failed(MediaDestination.GALLERY, MediaExportError.WriteFailed), gallery.state.value)
    }

    @Test
    fun aSecondTapWhilePreparingIsIgnoredAndResetCancels() = runTest {
        val gate = CompletableDeferred<Unit>()
        val api = FakeMediaApi().apply {
            this.gate = gate
            items["img1"] = ArrayDeque(listOf(item()))
        }
        val controller = controller(api = api)
        controller.start(MediaDestination.SHARE, item(expiresAt = now))
        runCurrent()
        controller.start(MediaDestination.GALLERY, item(expiresAt = now))
        assertEquals(MediaExportState.Preparing(MediaDestination.SHARE), controller.state.value)
        assertEquals(1, api.itemCalls.size)

        controller.reset()
        gate.complete(Unit)
        runCurrent()
        assertEquals(MediaExportState.Idle, controller.state.value)
    }
}
