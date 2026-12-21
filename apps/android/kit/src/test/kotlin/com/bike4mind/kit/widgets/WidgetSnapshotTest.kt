package com.bike4mind.kit.widgets

import com.bike4mind.kit.agents.AgentRunPhase
import com.bike4mind.kit.agents.AgentRunProgress
import com.bike4mind.kit.agents.AgentRunWatch
import com.bike4mind.kit.environment.ServerEnvironment
import com.bike4mind.kit.sessions.PendingAction
import io.ktor.client.HttpClient
import io.ktor.client.engine.mock.MockEngine
import io.ktor.client.engine.mock.respond
import io.ktor.http.HttpStatusCode
import java.nio.file.Files
import kotlin.test.AfterTest
import kotlin.test.Test
import kotlin.test.assertContentEquals
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.test.runTest

class FileWidgetSnapshotStoreTest {
    private val directory = Files.createTempDirectory("widgets").toFile()
    private val store = FileWidgetSnapshotStore(directory)

    @AfterTest
    fun cleanUp() {
        directory.deleteRecursively()
    }

    @Test
    fun aSavedSnapshotReadsBack() {
        assertNull(store.load(), "nothing written yet")
        val snapshot = WidgetSnapshot(credits = WidgetSnapshot.Credits(120.0, 5), pendingDecisions = WidgetSnapshot.PendingDecisions(1, 2, 6))
        store.save(snapshot)
        assertEquals(snapshot, FileWidgetSnapshotStore(directory).load())
    }

    @Test
    fun anUnreadableOrNewerSnapshotIsIgnored() {
        directory.mkdirs()
        directory.resolve("snapshot.json").writeText("{not json")
        assertNull(store.load())
        store.save(WidgetSnapshot(schemaVersion = WidgetSnapshot.CURRENT_SCHEMA_VERSION + 1))
        assertNull(store.load())
    }

    @Test
    fun onlyTheLatestThumbnailIsKeptAndResetDeletesEverything() {
        val first = store.saveThumbnail(byteArrayOf(1), "m1")
        val second = store.saveThumbnail(byteArrayOf(2), "../m2")
        assertNull(store.thumbnail(first), "the older thumbnail is gone")
        assertEquals(".._m2.img", second, "a slash never reaches the file name")
        assertContentEquals(byteArrayOf(2), store.thumbnail(second)?.readBytes())
        assertNull(store.thumbnail("../snapshot.json"))

        store.save(WidgetSnapshot(credits = WidgetSnapshot.Credits(1.0, 1)))
        store.reset()
        assertNull(store.load())
        assertNull(store.thumbnail(second))
    }
}

class WidgetSnapshotRecorderTest {
    private val store = MemoryWidgetSnapshotStore()
    private val redrawn = mutableListOf<Set<WidgetKind>>()
    private var now = 1_000L
    private val recorder = WidgetSnapshotRecorder(store, { redrawn += it }, now = { now })
    private val run = AgentRunWatch("q1", "e1", "s1", "Plan the offsite")

    @Test
    fun theBalanceRedrawsOnlyWhenItChanges() {
        recorder.recordCredits(10.0)
        now = 2_000
        recorder.recordCredits(10.0)
        assertEquals(WidgetSnapshot.Credits(10.0, 2_000), store.load()?.credits, "the observation time still moves")
        assertEquals(listOf(setOf(WidgetKind.CREDITS)), redrawn)
    }

    @Test
    fun openApprovalsRedrawEvenWhenTheCountHolds() {
        recorder.recordPendingDecisions(PendingDecisionCount(count = 1, approvals = 0, briefDecisions = 1))
        recorder.recordPendingDecisions(PendingDecisionCount(count = 1, approvals = 0, briefDecisions = 1))
        recorder.recordPendingDecisions(PendingDecisionCount(count = 2, approvals = 1, briefDecisions = 1))
        recorder.recordPendingDecisions(PendingDecisionCount(count = 2, approvals = 1, briefDecisions = 1))
        assertEquals(3, redrawn.size)
    }

    @Test
    fun runsAreCountedUntilTheyEnd() {
        recorder.runChanged(run, AgentRunProgress.starting)
        now = 2_000
        recorder.runChanged(AgentRunWatch("q2", "e2", "s2", "Inbox"), AgentRunProgress(AgentRunPhase.APPROVAL_NEEDED))
        assertEquals(
            WidgetSnapshot.RunningAgents(2, WidgetSnapshot.RunningAgents.Top("s2", "Inbox", needsUser = true), 2_000),
            store.load()?.runningAgents,
        )

        recorder.runChanged(run, AgentRunProgress(AgentRunPhase.COMPLETED))
        recorder.runEnded(AgentRunWatch("q2", "e2", "s2", "Inbox"))
        assertEquals(0, store.load()?.runningAgents?.count)
        assertNull(store.load()?.runningAgents?.top)
        assertTrue(redrawn.all { it == setOf(WidgetKind.RUNNING_AGENTS) })
    }

    @Test
    fun clearingRunsWritesNothingWhileTheWidgetHasNoData() {
        recorder.clearRunning()
        assertNull(store.load())
        recorder.runChanged(run, AgentRunProgress.starting)
        recorder.clearRunning()
        assertEquals(0, store.load()?.runningAgents?.count)
    }

    @Test
    fun theLatestImageIsRecordedOnceWithItsThumbnail() {
        recorder.recordLatestGeneration("m1", "Fox", 5, thumbnail = null)
        assertFalse(recorder.hasLatestGeneration("m1"), "no thumbnail yet, so it is fetched again")
        recorder.recordLatestGeneration("m1", "Fox", 5, byteArrayOf(9))
        assertTrue(recorder.hasLatestGeneration("m1"))
        recorder.recordLatestGeneration("m1", "Fox", 5, byteArrayOf(9))
        assertEquals(WidgetSnapshot.LatestGeneration("m1", "Fox", 5, "m1"), store.load()?.latestGeneration)
        assertEquals(2, redrawn.size)
    }

    @Test
    fun signingOutForgetsEverythingAndRedrawsEveryWidget() {
        recorder.recordCredits(10.0)
        recorder.runChanged(run, AgentRunProgress.starting)
        recorder.recordLatestGeneration("m1", "Fox", 5, byteArrayOf(9))
        redrawn.clear()

        recorder.signOut()

        assertNull(store.load())
        assertTrue(store.thumbnails.isEmpty())
        assertEquals(listOf(WidgetKind.entries.toSet()), redrawn)
        recorder.runEnded(run)
        assertNull(store.load(), "a run of the old account does not write again")
    }
}

class WidgetDisplaysTest {
    @Test
    fun noSnapshotIsAPlaceholderEverywhere() {
        val displays = WidgetDisplays(null, 0)
        assertEquals(RunningAgentsDisplay.Placeholder, displays.runningAgents())
        assertEquals(CreditsDisplay.Placeholder, displays.credits())
        assertEquals(LatestGenerationDisplay.Placeholder, displays.latestGeneration())
        assertEquals(PendingDecisionsDisplay.Placeholder, displays.pendingDecisions())
    }

    @Test
    fun runningAgentsAgeOut() {
        val running = WidgetSnapshot(runningAgents = WidgetSnapshot.RunningAgents(1, WidgetSnapshot.RunningAgents.Top("s1", " Plan ", false), 0))
        assertEquals(RunningAgentsDisplay.Active(1, "Plan", false, "s1"), WidgetDisplays(running, WidgetDisplays.RUNNING_AGENTS_FRESH_MS).runningAgents())
        assertEquals(RunningAgentsDisplay.Stale(0), WidgetDisplays(running, WidgetDisplays.RUNNING_AGENTS_FRESH_MS + 1).runningAgents())
        val idle = WidgetSnapshot(runningAgents = WidgetSnapshot.RunningAgents(0, null, 0))
        assertEquals(RunningAgentsDisplay.Idle, WidgetDisplays(idle, 0).runningAgents())
    }

    @Test
    fun anOldBalanceIsFlagged() {
        val snapshot = WidgetSnapshot(credits = WidgetSnapshot.Credits(42.0, 0))
        assertEquals(CreditsDisplay.Balance(42.0, 0, stale = false), WidgetDisplays(snapshot, WidgetDisplays.CREDITS_FRESH_MS).credits())
        assertEquals(CreditsDisplay.Balance(42.0, 0, stale = true), WidgetDisplays(snapshot, WidgetDisplays.CREDITS_FRESH_MS + 1).credits())
    }

    @Test
    fun approvalsLapseButBriefDecisionsStay() {
        val snapshot = WidgetSnapshot(pendingDecisions = WidgetSnapshot.PendingDecisions(approvals = 2, briefDecisions = 1, observedAtMs = 0))
        assertEquals(PendingDecisionsDisplay.Count(3), WidgetDisplays(snapshot, PendingAction.LIFETIME_MS).pendingDecisions())
        assertEquals(PendingDecisionsDisplay.Count(1), WidgetDisplays(snapshot, PendingAction.LIFETIME_MS + 1).pendingDecisions())
    }
}

class PendingDecisionsWireTest {
    @Test
    fun theCountIsReadFromItsRoute() = runTest {
        var path: String? = null
        val wire = PendingDecisionsWire(
            ServerEnvironment.Custom("https://staging.example.test"),
            HttpClient(
                MockEngine { request ->
                    path = request.url.encodedPath
                    respond("""{"count":3,"approvals":1,"briefDecisions":2,"briefId":"b1"}""", HttpStatusCode.OK)
                },
            ),
        )
        assertEquals(PendingDecisionCount(3, 1, 2), wire.count())
        assertEquals("/api/v1/pending-decisions", path)
    }
}
