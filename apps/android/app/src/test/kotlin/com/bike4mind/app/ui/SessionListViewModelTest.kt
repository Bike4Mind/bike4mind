package com.bike4mind.app.ui

import com.bike4mind.kit.artifacts.ArtifactError
import com.bike4mind.kit.networking.ApiException
import com.bike4mind.kit.sessions.SessionPage
import com.bike4mind.kit.sessions.SessionSummary
import java.io.IOException
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [36])
class SessionListViewModelTest {
    private val row = SessionSummary("1", "Trip planning", null, "2026-01-01T00:00:00Z")

    /** Answers each cursor from [pages]; a cursor mapped to an exception throws it. */
    private fun TestScope.model(pages: Map<String?, Any>): SessionListViewModel = SessionListViewModel(
        listPage = { cursor ->
            when (val answer = pages.getValue(cursor)) {
                is Exception -> throw answer
                else -> answer as SessionPage
            }
        },
        clientConfig = { throw IOException("offline") },
        scope = this,
    )

    @Test
    fun aLoadedEmptyFirstPageMarksTheListLoaded() = runTest {
        val model = model(mapOf(null to SessionPage(emptyList(), null)))
        advanceUntilIdle()
        val state = model.state.value
        assertTrue(state.loaded)
        assertFalse(state.loading)
        assertFalse(state.loadFailed)
    }

    @Test
    fun aFailedFirstPageIsMarkedAsTheFirstPage() = runTest {
        val model = model(mapOf(null to IOException("offline")))
        advanceUntilIdle()
        val state = model.state.value
        assertTrue(state.loadFailed)
        assertTrue(state.failedOnFirstPage)
        assertFalse(state.loaded)
        assertEquals(ArtifactError.Offline, state.loadError)
    }

    @Test
    fun aFailedNextPageIsNotTheFirstPage() = runTest {
        val model = model(mapOf(null to SessionPage(listOf(row), "next"), "next" to ApiException(500)))
        advanceUntilIdle()
        model.loadMore()
        advanceUntilIdle()
        val state = model.state.value
        assertTrue(state.loadFailed)
        assertFalse(state.failedOnFirstPage)
        assertTrue(state.loaded)
        assertEquals(listOf(row), state.sessions)
    }

    @Test
    fun aRefreshDuringALoadRunsOnceThatLoadEnds() = runTest {
        val created = SessionSummary("2", "New chat", null, "2026-01-02T00:00:00Z")
        var calls = 0
        val model = SessionListViewModel(
            listPage = { calls += 1; SessionPage(if (calls == 1) listOf(row) else listOf(created, row), null) },
            clientConfig = { throw IOException("offline") },
            scope = this,
        )
        assertTrue(model.state.value.loading)
        model.refresh()
        model.refresh()
        advanceUntilIdle()
        assertEquals(2, calls)
        assertEquals(listOf(created, row), model.state.value.sessions)
        assertFalse(model.state.value.loading)
    }

    @Test
    fun aLoadMoreDuringALoadIsNotQueued() = runTest {
        var calls = 0
        val model = SessionListViewModel(
            listPage = { calls += 1; SessionPage(listOf(row), "next") },
            clientConfig = { throw IOException("offline") },
            scope = this,
        )
        advanceUntilIdle()
        model.refresh()
        model.loadMore()
        advanceUntilIdle()
        assertEquals(2, calls)
    }

    @Test
    fun aRefusedLoadIsNotRetryable() = runTest {
        val model = model(mapOf(null to ApiException(404)))
        advanceUntilIdle()
        assertFalse(model.state.value.loadError!!.isRetryable)
    }
}
