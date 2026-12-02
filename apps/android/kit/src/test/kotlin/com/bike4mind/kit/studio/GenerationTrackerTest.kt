package com.bike4mind.kit.studio

import com.bike4mind.kit.networking.ApiException
import java.io.IOException
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest

@OptIn(ExperimentalCoroutinesApi::class)
class GenerationTrackerTest {
    private val api = FakeStudioApi()
    private val store = MemoryGenerationStore()

    private fun TestScope.tracker() = GenerationTracker(api, store, backgroundScope, now = { testScheduler.currentTime })

    private fun handle(id: String = "j1", startedAt: Long = 0) = GenerationHandle(GenerationKind.VIDEO, id, "waves", startedAt, "veo-4")

    @Test
    fun aGenerationIsPolledUntilItSucceedsThenForgottenByTheStore() = runTest {
        val tracker = tracker()
        api.statuses["j1"] = mutableListOf(
            GenerationStatus(GenerationPhase.Running(0.5)),
            GenerationStatus(GenerationPhase.Succeeded, "https://cdn.example.test/v.mp4", "f1"),
        )

        tracker.track(handle())
        runCurrent()
        assertEquals(listOf("j1"), store.handles.map { it.id }, "a running generation resumes after a relaunch")

        advanceTimeBy(2_001)
        assertEquals(GenerationPhase.Running(0.5), tracker.generations.value.single().phase)

        advanceTimeBy(3_001)
        val done = tracker.generations.value.single()
        assertEquals(GenerationPhase.Succeeded, done.phase)
        assertEquals("f1", done.resultFileId)
        assertEquals(1, tracker.succeededCount.value)
        runCurrent()
        assertEquals(emptyList(), store.handles)

        advanceTimeBy(60_000)
        assertEquals(2, api.statusCalls.size, "a settled generation is not polled again")
    }

    @Test
    fun anOfflinePollKeepsGoingAndAMissingJobIsDropped() = runTest {
        val tracker = tracker()
        api.statuses["j1"] = mutableListOf(IOException("offline"), ApiException(404))

        tracker.track(handle())
        advanceTimeBy(2_001)
        assertEquals(1, tracker.generations.value.size)

        advanceTimeBy(3_001)
        assertEquals(emptyList(), tracker.generations.value)
    }

    @Test
    fun aGenerationStillRunningAfterTheWindowTimesOutAndCanBeDismissed() = runTest {
        val tracker = tracker()
        tracker.track(handle())
        advanceTimeBy(GenerationTracker.POLL_WINDOW_MILLIS + 60_000)
        val calls = api.statusCalls.size

        advanceTimeBy(10 * 60_000)
        assertEquals(calls, api.statusCalls.size, "polling stops after the window")
        assertEquals(GenerationPhase.Failed(GenerationFailure.TimedOut), tracker.generations.value.single().phase)
        runCurrent()
        assertEquals(emptyList(), store.handles, "a timed-out generation does not come back on relaunch")
        tracker.dismiss("j1")
        assertEquals(emptyList(), tracker.generations.value)
    }

    @Test
    fun aResumedGenerationOlderThanTheWindowIsPolledOnceForItsOutcome() = runTest {
        advanceTimeBy(GenerationTracker.POLL_WINDOW_MILLIS + 10 * 60_000)
        store.handles = listOf(handle(startedAt = 0))
        api.statuses["j1"] = mutableListOf(GenerationStatus(GenerationPhase.Succeeded, "https://cdn.example.test/v.mp4", "f1"))
        val tracker = tracker()

        tracker.resume()
        advanceTimeBy(2_001)

        assertEquals(1, api.statusCalls.size)
        assertEquals(GenerationPhase.Succeeded, tracker.generations.value.single().phase)
        assertEquals(1, tracker.succeededCount.value)
    }

    @Test
    fun resumePicksUpRecentGenerationsOnlyAndOnce() = runTest {
        advanceTimeBy(GenerationTracker.RESUME_WINDOW_MILLIS + 10_000)
        val now = testScheduler.currentTime
        store.handles = listOf(handle("recent", startedAt = now - 1_000), handle("stale", startedAt = 0))
        val tracker = tracker()

        tracker.resume()
        tracker.resume()
        runCurrent()

        assertEquals(listOf("recent"), tracker.generations.value.map { it.id })
        assertEquals(listOf("recent"), store.handles.map { it.id })
    }

    @Test
    fun cancelAsksTheServerAndSettlesTheTile() = runTest {
        val tracker = tracker()
        tracker.track(handle())
        runCurrent()

        tracker.cancel("j1")

        assertEquals(listOf("j1"), api.cancelled)
        assertEquals(GenerationPhase.Cancelled, tracker.generations.value.single().phase)
        tracker.dismiss("j1")
        assertEquals(emptyList(), tracker.generations.value)
    }

    @Test
    fun aRunningTileCannotBeDismissed() = runTest {
        val tracker = tracker()
        tracker.track(handle())
        tracker.dismiss("j1")
        assertEquals(1, tracker.generations.value.size)
    }

    @Test
    fun resetForgetsEverythingAndStopsPolling() = runTest {
        val tracker = tracker()
        tracker.track(handle())
        runCurrent()

        tracker.reset()
        advanceUntilIdle()

        assertTrue(tracker.generations.value.isEmpty())
        assertEquals(emptyList(), store.handles)
        assertEquals(emptyList(), api.statusCalls)
    }
}
