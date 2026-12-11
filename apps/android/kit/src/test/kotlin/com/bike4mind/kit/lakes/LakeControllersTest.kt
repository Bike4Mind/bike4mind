@file:OptIn(ExperimentalCoroutinesApi::class)

package com.bike4mind.kit.lakes

import com.bike4mind.kit.networking.ApiException
import java.io.IOException
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest

class LakeControllersTest {
    private fun lake(id: String) = Lake(id, "Lake $id", builtIn = false, fileCount = 3, totalSizeBytes = 10, isPublic = false, canManage = true)
    private fun file(id: String) = LakeFile(id, "$id.md", "text/markdown", 1, null, null, null)

    private class FakeBackend(
        var lakes: List<Lake> = emptyList(),
        val pages: Map<String?, LakeFilePage> = emptyMap(),
        var failure: Exception? = null,
        var pageFailure: Exception? = null,
    ) : LakesBackend {
        val requestedCursors = mutableListOf<String?>()
        var lists = 0

        override suspend fun listLakes(): List<Lake> {
            lists++
            failure?.let { throw it }
            return lakes
        }

        override suspend fun getLake(id: String): Lake {
            failure?.let { throw it }
            return lakes.first { it.id == id }
        }

        override suspend fun listFiles(lakeId: String, cursor: String?, limit: Int): LakeFilePage {
            requestedCursors += cursor
            if (cursor != null) pageFailure?.let { throw it }
            return pages.getValue(cursor)
        }

        override suspend fun download(lakeId: String, fileId: String): LakeFileDownload = error("unused")
    }

    @Test
    fun theListLoadsOnceAndARefreshReplacesIt() = runTest {
        val backend = FakeBackend(lakes = listOf(lake("a"), lake("b")))
        val list = LakeListController(backend, this)

        list.load()
        list.load()
        runCurrent()
        assertEquals(1, backend.lists)
        assertEquals(listOf("a", "b"), list.state.value.lakes.map { it.id })

        backend.lakes = listOf(lake("c"))
        list.refresh()
        runCurrent()
        assertEquals(listOf("c"), list.state.value.lakes.map { it.id })
        assertTrue(list.state.value.loaded)
    }

    @Test
    fun aFailedListKeepsTheErrorUntilARetrySucceeds() = runTest {
        val backend = FakeBackend(lakes = listOf(lake("a")), failure = IOException("offline"))
        val list = LakeListController(backend, this)

        list.load()
        runCurrent()
        assertEquals(LakeError.Offline, list.state.value.error)
        assertFalse(list.state.value.loaded)

        backend.failure = null
        list.refresh()
        runCurrent()
        assertNull(list.state.value.error)
        assertEquals(listOf("a"), list.state.value.lakes.map { it.id })
    }

    @Test
    fun aCursorHandedBackUnchangedEndsThePaging() = runTest {
        val backend = FakeBackend(
            lakes = listOf(lake("l")),
            pages = mapOf(null to LakeFilePage(listOf(file("1")), "c1"), "c1" to LakeFilePage(listOf(file("2")), "c1")),
        )
        val detail = LakeDetailController("l", backend, this)

        detail.load()
        runCurrent()
        detail.loadMore()
        runCurrent()
        assertEquals(listOf("1", "2"), detail.state.value.files.map { it.id })
        assertEquals(false, detail.state.value.canLoadMore)
    }

    @Test
    fun loadMoreAppendsWithoutDuplicatesAndStopsAtTheLastPage() = runTest {
        val backend = FakeBackend(
            lakes = listOf(lake("l")),
            pages = mapOf(null to LakeFilePage(listOf(file("1"), file("2")), "c1"), "c1" to LakeFilePage(listOf(file("2"), file("3")), null)),
        )
        val detail = LakeDetailController("l", backend, this)

        detail.load()
        runCurrent()
        assertEquals("Lake l", detail.state.value.lake?.name)
        assertTrue(detail.state.value.canLoadMore)

        detail.loadMore()
        detail.loadMore()
        runCurrent()
        assertEquals(listOf("1", "2", "3"), detail.state.value.files.map { it.id })
        assertEquals(listOf(null, "c1"), backend.requestedCursors)
        assertFalse(detail.state.value.canLoadMore)

        detail.loadMore()
        runCurrent()
        assertEquals(listOf(null, "c1"), backend.requestedCursors)
    }

    @Test
    fun aFailedNextPageKeepsTheRowsAndRetriesFromTheSameCursor() = runTest {
        val backend = FakeBackend(
            lakes = listOf(lake("l")),
            pages = mapOf(null to LakeFilePage(listOf(file("1")), "c1"), "c1" to LakeFilePage(listOf(file("2")), null)),
            pageFailure = ApiException(500),
        )
        val detail = LakeDetailController("l", backend, this)

        detail.load()
        runCurrent()
        detail.loadMore()
        runCurrent()
        assertEquals(LakeError.Server(500), detail.state.value.moreError)
        assertEquals(listOf("1"), detail.state.value.files.map { it.id })
        assertFalse(detail.state.value.canLoadMore)

        detail.loadMore()
        runCurrent()
        assertEquals(listOf(null, "c1"), backend.requestedCursors)

        backend.pageFailure = null
        detail.retryLoadMore()
        runCurrent()
        assertNull(detail.state.value.moreError)
        assertEquals(listOf("1", "2"), detail.state.value.files.map { it.id })
    }

    @Test
    fun aMissingLakeIsNotFoundAndNotRetryable() = runTest {
        val backend = FakeBackend(failure = ApiException(404), pages = mapOf(null to LakeFilePage(emptyList(), null)))
        val detail = LakeDetailController("gone", backend, this)

        detail.load()
        runCurrent()
        assertEquals(LakeError.NotFound, detail.state.value.error)
        assertFalse(detail.state.value.error!!.isRetryable)
        assertFalse(detail.state.value.loaded)
    }
}
