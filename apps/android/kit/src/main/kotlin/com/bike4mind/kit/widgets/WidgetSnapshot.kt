package com.bike4mind.kit.widgets

import kotlinx.serialization.Serializable

/**
 * What the home-screen widgets show, written by the app and read by the widgets. The widgets never touch the
 * network or the session: the app writes this small snapshot when it learns something (a credits or decisions fetch,
 * an agent run's progress, the gallery's newest image) and asks the widgets to redraw. Every part is optional because
 * the app only knows what it has fetched so far. Times are epoch milliseconds. Twin of apps/ios
 * B4MKit/Widgets/WidgetSnapshot.swift.
 */
@Serializable
data class WidgetSnapshot(
    val schemaVersion: Int = CURRENT_SCHEMA_VERSION,
    val runningAgents: RunningAgents? = null,
    val credits: Credits? = null,
    val latestGeneration: LatestGeneration? = null,
    val pendingDecisions: PendingDecisions? = null,
) {
    @Serializable
    data class RunningAgents(val count: Int, val top: Top?, val observedAtMs: Long) {
        /** The run the widget names: the one seen most recently. [needsUser] when it waits on an approval or input. */
        @Serializable
        data class Top(val sessionId: String, val title: String, val needsUser: Boolean)
    }

    @Serializable
    data class Credits(val balance: Double, val observedAtMs: Long)

    @Serializable
    data class LatestGeneration(
        val mediaId: String,
        val title: String,
        val createdAtMs: Long,
        /** File name in the store's thumbnail folder; null when the thumbnail could not be saved. */
        val thumbnailFileName: String? = null,
    )

    /** The server's count, split so the widget can drop approvals once they must have lapsed. */
    @Serializable
    data class PendingDecisions(val approvals: Int, val briefDecisions: Int, val observedAtMs: Long)

    companion object {
        /** Bumped when the shape changes incompatibly; a reader ignores a snapshot it cannot read. */
        const val CURRENT_SCHEMA_VERSION = 1
    }
}

/** The four widgets, so the app redraws only the ones whose data changed. */
enum class WidgetKind { RUNNING_AGENTS, CREDITS, LATEST_GENERATION, PENDING_DECISIONS }

/** Redraws widgets. The app implements it over Glance; :kit stays free of Android. */
fun interface WidgetUpdater {
    fun update(kinds: Set<WidgetKind>)
}
