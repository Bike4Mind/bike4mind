package com.bike4mind.kit.studio

import com.bike4mind.kit.networking.ApiException
import java.io.IOException
import kotlin.test.Test
import kotlin.test.assertFalse
import kotlin.test.assertFailsWith
import kotlin.test.assertEquals
import kotlin.test.assertTrue
import kotlinx.coroutines.CoroutineExceptionHandler
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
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
    fun aGenerationStillRunningAfterTheWindowStopsTrackingAndCanBeDismissed() = runTest {
        val tracker = tracker()
        tracker.track(handle())
        advanceTimeBy(GenerationTracker.POLL_WINDOW_MILLIS + 60_000)
        val calls = api.statusCalls.size

        advanceTimeBy(10 * 60_000)
        assertEquals(calls, api.statusCalls.size)
        assertEquals(GenerationPhase.Running(null), tracker.generations.value.single().phase)
        assertTrue(tracker.generations.value.single().trackingStopped)
        assertFalse(tracker.generations.value.single().isPolling)
        assertTrue(tracker.generations.value.single().canDismiss)
        tracker.dismiss("j1")
        runCurrent()
        assertTrue(tracker.generations.value.isEmpty())
        assertTrue(store.handles.isEmpty())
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
    @Test
    fun anOlderResumedJobGetsAnAuthoritativeStatusBeforeLocalExpiry() = runTest {
        advanceTimeBy(40 * 60_000)
        store.handles = listOf(handle())
        api.statuses["j1"] = mutableListOf(GenerationStatus(GenerationPhase.Succeeded, "https://cdn.example.test/v.mp4", "f1"))
        val tracker = tracker()
        tracker.resume()
        advanceTimeBy(2_001)
        assertEquals(listOf("j1"), api.statusCalls)
        assertEquals(GenerationPhase.Succeeded, tracker.generations.value.single().phase)
        assertEquals("f1", tracker.generations.value.single().resultFileId)
        assertEquals(1, tracker.succeededCount.value)
    }

    @Test
    fun aLoadCapturedBeforeSignOutCannotRestoreTheOldAccount() = runTest {
        val captured = CompletableDeferred<Unit>()
        val release = CompletableDeferred<Unit>()
        val saves = mutableListOf<List<GenerationHandle>>()
        val heldStore = object : GenerationStore {
            override suspend fun load(): List<GenerationHandle> {
                val old = listOf(handle())
                captured.complete(Unit)
                withContext(NonCancellable) { release.await() }
                return old
            }
            override suspend fun save(handles: List<GenerationHandle>) { saves += handles }
        }
        val tracker = GenerationTracker(api, heldStore, backgroundScope, now = { testScheduler.currentTime })
        tracker.resume()
        captured.await()
        val reset = backgroundScope.launch { tracker.reset() }
        runCurrent()
        release.complete(Unit)
        reset.join()
        runCurrent()
        assertTrue(tracker.generations.value.isEmpty())
        assertTrue(saves.all { it.isEmpty() }, "old prompts must not be saved after reset")
        assertTrue(api.statusCalls.isEmpty())
    }

    @Test
    fun anOlderOfflineOrRunningJobStopsLocallyWithoutInventingAnOutcome() = runTest {
        advanceTimeBy(40 * 60_000)
        store.handles = listOf(handle("running"), handle("offline"))
        api.statuses["offline"] = mutableListOf(IOException("offline"))
        val tracker = tracker()
        tracker.resume()
        advanceTimeBy(2_001)
        assertEquals(setOf("running", "offline"), api.statusCalls.toSet())
        assertTrue(tracker.generations.value.all { it.trackingStopped && it.canDismiss && !it.isPolling && !it.phase.isTerminal })
        assertEquals(0, tracker.succeededCount.value)
        assertTrue(api.generated.isEmpty())
        assertTrue(api.cancelled.isEmpty())
        tracker.generations.value.forEach { tracker.dismiss(it.id) }
        runCurrent()
        assertTrue(store.handles.isEmpty())
    }

    @Test
    fun aNewResumeWaitsForTheDurableClearEvenWhenAnOldSaveIsHeld() = runTest {
        val releaseSave = CompletableDeferred<Unit>()
        val startedSave = CompletableDeferred<Unit>()
        val events = mutableListOf<String>()
        var saved = emptyList<GenerationHandle>()
        val heldStore = object : GenerationStore {
            override suspend fun load(): List<GenerationHandle> {
                events += "load"
                return saved
            }
            override suspend fun save(handles: List<GenerationHandle>) {
                if (handles.isNotEmpty() && !startedSave.isCompleted) {
                    startedSave.complete(Unit)
                    releaseSave.await()
                }
                saved = handles
                events += if (handles.isEmpty()) "clear" else "save"
            }
        }
        val tracker = GenerationTracker(api, heldStore, backgroundScope, now = { testScheduler.currentTime })
        tracker.track(handle())
        startedSave.await()
        val clear = tracker.beginReset()
        tracker.resume()
        runCurrent()
        assertTrue(events.isEmpty())
        releaseSave.complete(Unit)
        clear.await()
        runCurrent()
        assertEquals(listOf("save", "clear", "load", "clear"), events)
        assertTrue(tracker.generations.value.isEmpty())
        assertTrue(saved.isEmpty())
        tracker.track(handle("new"))
        runCurrent()
        assertEquals(listOf("new"), saved.map { it.id })
    }

    @Test
    fun aFailedClearPreventsAnotherAccountFromLoadingOldRows() = runTest {
        var loads = 0
        val errors = mutableListOf<Throwable>()
        val failingStore = object : GenerationStore {
            override suspend fun load(): List<GenerationHandle> { loads++; return listOf(handle()) }
            override suspend fun save(handles: List<GenerationHandle>) { throw IOException("clear failed") }
        }
        val scope = CoroutineScope(backgroundScope.coroutineContext + SupervisorJob() + CoroutineExceptionHandler { _, error -> errors += error })
        val tracker = GenerationTracker(api, failingStore, scope)
        assertFailsWith<IOException> { tracker.beginReset().await() }
        tracker.resume()
        runCurrent()
        assertEquals(0, loads)
        assertTrue(tracker.generations.value.isEmpty())
        assertTrue(errors.single() is IOException)
        scope.cancel()
    }

    @Test
    fun aCancelledResetWaiterDoesNotCancelTheGraphOwnedClear() = runTest {
        val release = CompletableDeferred<Unit>()
        var cleared = false
        val heldStore = object : GenerationStore {
            override suspend fun load(): List<GenerationHandle> = emptyList()
            override suspend fun save(handles: List<GenerationHandle>) { release.await(); cleared = true }
        }
        val tracker = GenerationTracker(api, heldStore, backgroundScope)
        val waiter = backgroundScope.launch { tracker.reset() }
        runCurrent()
        waiter.cancel()
        release.complete(Unit)
        runCurrent()
        assertTrue(cleared)
    }

    @Test
    fun cancellingALocallyStoppedJobShowsTheConfirmedRemoteOutcome() = runTest {
        advanceTimeBy(40 * 60_000)
        store.handles = listOf(handle())
        val tracker = tracker()
        tracker.resume()
        advanceTimeBy(2_001)
        assertTrue(tracker.generations.value.single().trackingStopped)
        tracker.cancel("j1")
        assertEquals(GenerationPhase.Cancelled, tracker.generations.value.single().phase)
        assertFalse(tracker.generations.value.single().trackingStopped)
        assertTrue(tracker.generations.value.single().canDismiss)
    }

}
