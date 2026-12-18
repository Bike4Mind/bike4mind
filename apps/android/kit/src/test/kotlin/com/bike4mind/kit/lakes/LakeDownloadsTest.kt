package com.bike4mind.kit.lakes

import java.time.Instant
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertIs
import kotlinx.coroutines.test.runTest

class LakeDownloadsTest {
    private val file = LakeFile("f1", "a.png", "image/png", 10, "clean", "ready", null)
    private var now = Instant.parse("2026-12-01T12:00:00Z")

    private inner class FakeBackend(private val replies: ArrayDeque<LakeFileDownload>) : LakesBackend {
        var downloads = 0

        override suspend fun download(lakeId: String, fileId: String): LakeFileDownload {
            downloads++
            return replies.removeFirst()
        }

        override suspend fun listLakes() = error("unused")
        override suspend fun getLake(id: String) = error("unused")
        override suspend fun listFiles(lakeId: String, cursor: String?, limit: Int) = error("unused")
    }

    private fun signed(url: String, expiresIn: Long) = LakeFileDownload(file, url, now.plusSeconds(expiresIn))

    @Test
    fun aFreshUrlIsReused() = runTest {
        val backend = FakeBackend(ArrayDeque(listOf(signed("u1", 600))))
        val downloads = LakeDownloads(backend) { now }

        assertEquals(LakeDownloadResult.Ready(file, "u1"), downloads.resolve("l1", "f1"))
        now = now.plusSeconds(500)
        assertEquals(LakeDownloadResult.Ready(file, "u1"), downloads.resolve("l1", "f1"))
        assertEquals(1, backend.downloads)
    }

    @Test
    fun aUrlWithinThirtySecondsOfExpiryIsRefetched() = runTest {
        val backend = FakeBackend(ArrayDeque(listOf(signed("u1", 600), signed("u2", 600))))
        val downloads = LakeDownloads(backend) { now }

        downloads.resolve("l1", "f1")
        now = now.plusSeconds(570)
        assertEquals(LakeDownloadResult.Ready(file, "u2"), downloads.resolve("l1", "f1"))
        assertEquals(2, backend.downloads)
    }

    @Test
    fun aUrlOneSecondOutsideTheMarginIsStillReused() = runTest {
        val backend = FakeBackend(ArrayDeque(listOf(signed("u1", 600))))
        val downloads = LakeDownloads(backend) { now }

        downloads.resolve("l1", "f1")
        now = now.plusSeconds(569)
        downloads.resolve("l1", "f1")
        assertEquals(1, backend.downloads)
    }

    @Test
    fun noUrlIsStillProcessingAndIsAskedForAgainNextTime() = runTest {
        val backend = FakeBackend(ArrayDeque(listOf(LakeFileDownload(file, null, null), signed("u1", 600))))
        val downloads = LakeDownloads(backend) { now }

        assertIs<LakeDownloadResult.StillProcessing>(downloads.resolve("l1", "f1"))
        assertEquals(LakeDownloadResult.Ready(file, "u1"), downloads.resolve("l1", "f1"))
    }

    @Test
    fun aUrlWithNoExpiryIsNotCachedAndInvalidateForcesARefetch() = runTest {
        val backend = FakeBackend(
            ArrayDeque(listOf(LakeFileDownload(file, "u0", null), signed("u1", 600), signed("u2", 600))),
        )
        val downloads = LakeDownloads(backend) { now }

        downloads.resolve("l1", "f1")
        downloads.resolve("l1", "f1")
        downloads.invalidate("l1", "f1")
        assertEquals(LakeDownloadResult.Ready(file, "u2"), downloads.resolve("l1", "f1"))
        assertEquals(3, backend.downloads)
    }
}
