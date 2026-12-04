package com.bike4mind.kit.feedback

import com.bike4mind.kit.approvals.ApprovalCardState
import com.bike4mind.kit.approvals.PendingActionFailure
import com.bike4mind.kit.sessions.Quest
import com.bike4mind.kit.sessions.QuestStatus

/**
 * The app's haptic vocabulary, named by what happened rather than by the platform effect that plays it; the app maps
 * each to a HapticFeedbackType. Twin of the iOS vocabulary; [turn] mirrors ChatHaptic.transition in
 * apps/ios/Packages/B4MKit/Sources/B4MKit/Chat/ChatHaptic.swift.
 */
enum class Haptic {
    TAP, STARTED, NEEDS_ATTENTION, FINISHED, FAILED;

    companion object {
        private const val ERROR_TYPE = "error"

        /** An approval answered here finishes; a failure the user can act on fails; a settled one stays silent. */
        fun approval(old: ApprovalCardState?, new: ApprovalCardState?): Haptic? = when (new) {
            is ApprovalCardState.Answered -> FINISHED.takeIf { old !is ApprovalCardState.Answered }
            is ApprovalCardState.Failed -> when (new.failure) {
                PendingActionFailure.Replaced, PendingActionFailure.Expired, PendingActionFailure.AlreadyResolved -> null
                else -> FAILED.takeIf { old !is ApprovalCardState.Failed }
            }
            ApprovalCardState.Open, is ApprovalCardState.Submitting, null -> null
        }

        /** The edge a turn crossed between two snapshots; a repeated snapshot crosses none. Order matches iOS. */
        fun turn(old: Quest?, new: Quest): Haptic? = when {
            new.status.isTerminal && old?.status?.isTerminal != true -> if (new.failed) FAILED else FINISHED
            new.type == ERROR_TYPE && old?.type != ERROR_TYPE -> FAILED
            new.pendingAction != null && new.pendingAction != old?.pendingAction -> NEEDS_ATTENTION
            new.status == QuestStatus.RUNNING && old?.status != QuestStatus.RUNNING -> STARTED
            else -> null
        }

        /** A pull-to-refresh settling: only the refreshing true -> false edge plays. */
        fun refresh(wasRefreshing: Boolean, refreshing: Boolean, failed: Boolean): Haptic? = when {
            wasRefreshing && !refreshing -> if (failed) FAILED else FINISHED
            else -> null
        }
    }
}

/** One haptic to play. [sequence] rises with every new event, so the same [haptic] twice in a row still plays twice. */
data class HapticTrigger(val haptic: Haptic, val sequence: Int)
