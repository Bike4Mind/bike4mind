package com.bike4mind.kit.widgets

import com.bike4mind.kit.agents.AgentRunProgress
import com.bike4mind.kit.agents.AgentRunTracker
import com.bike4mind.kit.agents.AgentRunWatch
import java.io.IOException

/**
 * Turns what the app observes into the widget snapshot, and redraws a widget only when what it would draw changed.
 * Running agents come from the agent-run monitor, which already follows every run this app started, so it is an
 * [AgentRunTracker]. Twin of apps/ios B4MKit/Widgets/WidgetSnapshotRecorder.swift. Thread-safe: the monitor reports
 * from background threads.
 */
class WidgetSnapshotRecorder(
    private val store: WidgetSnapshotStore,
    private val updater: WidgetUpdater,
    private val now: () -> Long = System::currentTimeMillis,
    private val log: (String, Throwable) -> Unit = { _, _ -> },
) : AgentRunTracker {
    private data class ActiveRun(val sessionId: String, val title: String, val needsUser: Boolean, val touchedAtMs: Long)

    private val activeRuns = mutableMapOf<String, ActiveRun>()

    @Synchronized
    fun recordCredits(balance: Double) {
        val snapshot = store.load() ?: WidgetSnapshot()
        val changed = snapshot.credits?.balance != balance
        write(snapshot.copy(credits = WidgetSnapshot.Credits(balance, now())), if (changed) setOf(WidgetKind.CREDITS) else emptySet())
    }

    /**
     * An open approval may lapse or be answered elsewhere without the count changing, so a write that still holds
     * approvals redraws too: the widget counts their lifetime from the new observation.
     */
    @Synchronized
    fun recordPendingDecisions(count: PendingDecisionCount) {
        val snapshot = store.load() ?: WidgetSnapshot()
        val previous = snapshot.pendingDecisions
        val changed = previous?.approvals != count.approvals || previous.briefDecisions != count.briefDecisions
        val pending = WidgetSnapshot.PendingDecisions(count.approvals, count.briefDecisions, now())
        write(snapshot.copy(pendingDecisions = pending), if (changed || count.approvals > 0) setOf(WidgetKind.PENDING_DECISIONS) else emptySet())
    }

    /** [thumbnail] is encoded image bytes; without them the widget shows the title only. */
    @Synchronized
    fun recordLatestGeneration(mediaId: String, title: String, createdAtMs: Long, thumbnail: ByteArray?) {
        val snapshot = store.load() ?: WidgetSnapshot()
        val existing = snapshot.latestGeneration
        if (existing != null && existing.mediaId == mediaId && (existing.thumbnailFileName != null || thumbnail == null)) return
        val fileName = thumbnail?.let {
            try {
                store.saveThumbnail(it, mediaId)
            } catch (failed: IOException) {
                log("Saving the widget thumbnail failed", failed)
                null
            }
        }
        val latest = WidgetSnapshot.LatestGeneration(mediaId, title, createdAtMs, fileName)
        write(snapshot.copy(latestGeneration = latest), setOf(WidgetKind.LATEST_GENERATION))
    }

    @Synchronized
    override fun runChanged(run: AgentRunWatch, progress: AgentRunProgress) {
        if (progress.phase.isTerminal) {
            activeRuns.remove(run.executionId)
        } else {
            activeRuns[run.executionId] = ActiveRun(run.sessionId, run.title, progress.phase.needsUser, now())
        }
        publishRunning()
    }

    @Synchronized
    override fun runEnded(run: AgentRunWatch) {
        if (activeRuns.remove(run.executionId) != null) publishRunning()
    }

    /** Whether [mediaId] is already the latest generation with its thumbnail, so there is nothing to fetch. */
    @Synchronized
    fun hasLatestGeneration(mediaId: String): Boolean =
        store.load()?.latestGeneration?.let { it.mediaId == mediaId && it.thumbnailFileName != null } == true

    /** A fresh process follows no run yet, so it knows of none. Writes nothing while the widget has no data. */
    @Synchronized
    fun clearRunning() {
        activeRuns.clear()
        if (store.load()?.runningAgents != null) publishRunning()
    }

    /** Forgets everything: a signed-out device must not keep showing the last account's data. */
    @Synchronized
    fun signOut() {
        activeRuns.clear()
        store.reset()
        updater.update(WidgetKind.entries.toSet())
    }

    private fun publishRunning() {
        val snapshot = store.load() ?: WidgetSnapshot()
        val lead = activeRuns.values.maxByOrNull { it.touchedAtMs }
        val top = lead?.let { WidgetSnapshot.RunningAgents.Top(it.sessionId, it.title, it.needsUser) }
        val previous = snapshot.runningAgents
        val changed = previous?.count != activeRuns.size || previous.top != top
        // Stamped with when the lead was last seen, so the widget still ages out a run nobody reports on any more.
        val running = WidgetSnapshot.RunningAgents(activeRuns.size, top, lead?.touchedAtMs ?: now())
        write(snapshot.copy(runningAgents = running), if (changed) setOf(WidgetKind.RUNNING_AGENTS) else emptySet())
    }

    private fun write(snapshot: WidgetSnapshot, redraw: Set<WidgetKind>) {
        try {
            store.save(snapshot)
        } catch (failed: IOException) {
            // The widgets keep what they last drew.
            log("Saving the widget snapshot failed", failed)
            return
        }
        if (redraw.isNotEmpty()) updater.update(redraw)
    }
}
