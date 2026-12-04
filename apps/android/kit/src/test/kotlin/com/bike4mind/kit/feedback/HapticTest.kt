package com.bike4mind.kit.feedback

import com.bike4mind.kit.approvals.ApprovalCardState
import com.bike4mind.kit.approvals.PendingActionDecision
import com.bike4mind.kit.approvals.PendingActionFailure
import com.bike4mind.kit.approvals.PendingActionResult
import com.bike4mind.kit.sessions.PendingAction
import com.bike4mind.kit.sessions.Quest
import com.bike4mind.kit.sessions.QuestStatus
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull

class HapticTest {
    private val answered = ApprovalCardState.Answered(PendingActionResult(PendingActionDecision.APPROVE))
    private val submitting = ApprovalCardState.Submitting(PendingActionDecision.APPROVE)
    private val action = PendingAction("send_email", emptyMap(), requestedAtMs = 1_000)

    private fun quest(status: QuestStatus, type: String? = "message", pendingAction: PendingAction? = null) =
        Quest("q1", "s1", "Hi", null, status, type, null, pendingAction)

    @Test
    fun anApprovalAnsweredHereFinishesOnce() {
        assertEquals(Haptic.FINISHED, Haptic.approval(submitting, answered))
        assertEquals(Haptic.FINISHED, Haptic.approval(null, answered))
        assertNull(Haptic.approval(answered, answered))
    }

    @Test
    fun anActionableApprovalFailureFailsAndARetryThatFailsAgainFailsAgain() {
        val serverError = ApprovalCardState.Failed(PendingActionFailure.ServerError)
        assertEquals(Haptic.FAILED, Haptic.approval(submitting, serverError))
        assertEquals(Haptic.FAILED, Haptic.approval(submitting, ApprovalCardState.Failed(PendingActionFailure.NotFound)))
        assertNull(Haptic.approval(serverError, serverError))
    }

    @Test
    fun aSettledApprovalFailureIsSilent() {
        listOf(PendingActionFailure.Replaced, PendingActionFailure.Expired, PendingActionFailure.AlreadyResolved).forEach {
            assertNull(Haptic.approval(submitting, ApprovalCardState.Failed(it)), "$it")
        }
    }

    @Test
    fun openAndSubmittingApprovalsAreSilent() {
        assertNull(Haptic.approval(null, ApprovalCardState.Open))
        assertNull(Haptic.approval(ApprovalCardState.Open, submitting))
        assertNull(Haptic.approval(answered, null))
    }

    @Test
    fun aTurnReachingTheEndFinishesOrFailsOnce() {
        assertEquals(Haptic.FINISHED, Haptic.turn(quest(QuestStatus.RUNNING), quest(QuestStatus.DONE)))
        assertEquals(Haptic.FAILED, Haptic.turn(quest(QuestStatus.RUNNING), quest(QuestStatus.STOPPED)))
        assertEquals(Haptic.FAILED, Haptic.turn(quest(QuestStatus.RUNNING), quest(QuestStatus.DONE, type = "error")))
        assertEquals(Haptic.FINISHED, Haptic.turn(null, quest(QuestStatus.DONE)))
        assertNull(Haptic.turn(quest(QuestStatus.DONE), quest(QuestStatus.DONE)))
        assertNull(Haptic.turn(quest(QuestStatus.STOPPED), quest(QuestStatus.DONE)))
    }

    @Test
    fun aNewPendingActionNeedsAttentionOnce() {
        assertEquals(Haptic.NEEDS_ATTENTION, Haptic.turn(quest(QuestStatus.RUNNING), quest(QuestStatus.RUNNING, pendingAction = action)))
        assertNull(Haptic.turn(quest(QuestStatus.RUNNING, pendingAction = action), quest(QuestStatus.RUNNING, pendingAction = action)))
        val next = action.copy(requestedAtMs = 2_000)
        assertEquals(Haptic.NEEDS_ATTENTION, Haptic.turn(quest(QuestStatus.RUNNING, pendingAction = action), quest(QuestStatus.RUNNING, pendingAction = next)))
        assertEquals(Haptic.NEEDS_ATTENTION, Haptic.turn(quest(QuestStatus.DONE), quest(QuestStatus.DONE, pendingAction = action)))
        assertNull(Haptic.turn(quest(QuestStatus.DONE, pendingAction = action), quest(QuestStatus.DONE)))
    }

    @Test
    fun theTerminalEdgeWinsOverANewPendingAction() {
        assertEquals(Haptic.FINISHED, Haptic.turn(quest(QuestStatus.RUNNING), quest(QuestStatus.DONE, pendingAction = action)))
    }

    @Test
    fun aTurnTurningIntoAnErrorFailsOnce() {
        assertEquals(Haptic.FAILED, Haptic.turn(quest(QuestStatus.RUNNING), quest(QuestStatus.RUNNING, type = "error")))
        assertEquals(Haptic.FAILED, Haptic.turn(null, quest(QuestStatus.PENDING, type = "error")))
        assertNull(Haptic.turn(quest(QuestStatus.RUNNING, type = "error"), quest(QuestStatus.RUNNING, type = "error")))
        assertEquals(
            Haptic.FAILED,
            Haptic.turn(quest(QuestStatus.RUNNING), quest(QuestStatus.RUNNING, type = "error", pendingAction = action)),
        )
    }

    @Test
    fun aTurnStartingRunningStartsOnce() {
        assertEquals(Haptic.STARTED, Haptic.turn(quest(QuestStatus.PENDING), quest(QuestStatus.RUNNING)))
        assertNull(Haptic.turn(quest(QuestStatus.RUNNING), quest(QuestStatus.RUNNING)))
        assertNull(Haptic.turn(quest(QuestStatus.PENDING), quest(QuestStatus.PENDING)))
    }

    @Test
    fun onlyARefreshSettlingPlays() {
        assertEquals(Haptic.FINISHED, Haptic.refresh(wasRefreshing = true, refreshing = false, failed = false))
        assertEquals(Haptic.FAILED, Haptic.refresh(wasRefreshing = true, refreshing = false, failed = true))
        assertNull(Haptic.refresh(wasRefreshing = false, refreshing = true, failed = false))
        assertNull(Haptic.refresh(wasRefreshing = true, refreshing = true, failed = false))
        assertNull(Haptic.refresh(wasRefreshing = false, refreshing = false, failed = true))
    }
}
