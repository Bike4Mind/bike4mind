package com.bike4mind.kit.widgets

import com.bike4mind.kit.sessions.PendingAction

/** What the running-agents widget draws. */
sealed interface RunningAgentsDisplay {
    /** Nothing written yet: first launch or signed out. */
    data object Placeholder : RunningAgentsDisplay

    /** The last observation is too old to claim anything is still running. */
    data class Stale(val observedAtMs: Long) : RunningAgentsDisplay

    data object Idle : RunningAgentsDisplay

    data class Active(val count: Int, val title: String, val needsUser: Boolean, val sessionId: String) : RunningAgentsDisplay
}

sealed interface CreditsDisplay {
    data object Placeholder : CreditsDisplay

    /** [stale]: old enough that the widget says when it was seen rather than imply it is current. */
    data class Balance(val balance: Double, val observedAtMs: Long, val stale: Boolean) : CreditsDisplay
}

sealed interface LatestGenerationDisplay {
    data object Placeholder : LatestGenerationDisplay

    data class Image(val mediaId: String, val title: String, val thumbnailFileName: String?, val createdAtMs: Long) : LatestGenerationDisplay
}

sealed interface PendingDecisionsDisplay {
    data object Placeholder : PendingDecisionsDisplay

    data class Count(val count: Int) : PendingDecisionsDisplay
}

/**
 * Pure mapping from the snapshot to what each widget draws, so the staleness rules are tested without a widget host.
 * Twin of apps/ios B4MKit/Widgets/WidgetEntryMapper.swift.
 */
class WidgetDisplays(private val snapshot: WidgetSnapshot?, private val nowMs: Long) {
    fun runningAgents(): RunningAgentsDisplay {
        val running = snapshot?.runningAgents ?: return RunningAgentsDisplay.Placeholder
        if (nowMs - running.observedAtMs > RUNNING_AGENTS_FRESH_MS) return RunningAgentsDisplay.Stale(running.observedAtMs)
        val top = running.top
        if (running.count <= 0 || top == null) return RunningAgentsDisplay.Idle
        return RunningAgentsDisplay.Active(running.count, top.title.trim(), top.needsUser, top.sessionId)
    }

    fun credits(): CreditsDisplay {
        val credits = snapshot?.credits ?: return CreditsDisplay.Placeholder
        return CreditsDisplay.Balance(credits.balance, credits.observedAtMs, nowMs - credits.observedAtMs > CREDITS_FRESH_MS)
    }

    fun latestGeneration(): LatestGenerationDisplay {
        val latest = snapshot?.latestGeneration ?: return LatestGenerationDisplay.Placeholder
        return LatestGenerationDisplay.Image(latest.mediaId, latest.title, latest.thumbnailFileName, latest.createdAtMs)
    }

    /**
     * Every approval counted was raised before it was observed, so one lifetime later none can still be open. The
     * brief's decisions stay until the app observes a new count.
     */
    fun pendingDecisions(): PendingDecisionsDisplay {
        val pending = snapshot?.pendingDecisions ?: return PendingDecisionsDisplay.Placeholder
        val approvals = if (nowMs - pending.observedAtMs > PendingAction.LIFETIME_MS) 0 else pending.approvals
        return PendingDecisionsDisplay.Count(approvals + pending.briefDecisions)
    }

    companion object {
        /** The app reports runs only while it follows them, so an older observation is not trusted (ms). */
        const val RUNNING_AGENTS_FRESH_MS = 15 * 60 * 1000L

        /** A balance older than this is shown with when it was seen (ms). */
        const val CREDITS_FRESH_MS = 24 * 60 * 60 * 1000L
    }
}
