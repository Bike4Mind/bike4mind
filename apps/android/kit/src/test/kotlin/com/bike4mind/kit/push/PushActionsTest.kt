package com.bike4mind.kit.push

import com.bike4mind.kit.approvals.PendingActionDecision
import com.bike4mind.kit.approvals.PendingActionFailure
import com.bike4mind.kit.approvals.PendingActionOutcome
import com.bike4mind.kit.approvals.PendingActionResult
import com.bike4mind.kit.approvals.PendingActionTarget
import com.bike4mind.kit.briefs.Brief
import com.bike4mind.kit.briefs.BriefApi
import com.bike4mind.kit.briefs.BriefApprovalRef
import com.bike4mind.kit.briefs.BriefDecision
import com.bike4mind.kit.briefs.BriefDecisionEdit
import com.bike4mind.kit.briefs.BriefDecisionOutcome
import com.bike4mind.kit.briefs.BriefStatus
import com.bike4mind.kit.networking.ApiException
import com.bike4mind.kit.networking.ClientUpgradeNotice
import com.bike4mind.kit.networking.UpgradeRequiredException
import java.io.IOException
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertNull
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.test.runTest

class PushActionsTest {
    private fun data(vararg pairs: Pair<String, String>): (String) -> String? = mapOf(*pairs)::get

    @Test
    fun anApprovalPushNamesItsPendingAction() {
        val actions = PushActions.from(data("actions" to "approval", "questId" to "quest-1", "pendingActionTs" to "1700"))
        assertEquals(PushActions.Approval(PendingActionTarget("quest-1", 1700)), actions)
    }

    @Test
    fun anApprovalWithoutAUsableTargetOffersNoButtons() {
        assertNull(PushActions.from(data("actions" to "approval", "questId" to "quest-1")))
        assertNull(PushActions.from(data("actions" to "approval", "questId" to "quest-1", "pendingActionTs" to "0")))
        assertNull(PushActions.from(data("actions" to "approval", "questId" to "../x", "pendingActionTs" to "5")))
        assertNull(PushActions.from(data("actions" to "something_newer", "questId" to "q", "pendingActionTs" to "5")))
    }

    @Test
    fun aBriefApprovalPushNamesItsBrief() {
        assertEquals(PushActions.BriefApproval("brief-1"), PushActions.from(data("actions" to "brief_approval", "briefId" to "brief-1")))
    }

    @Test
    fun onlyADataOnlyPushWithATitleIsDrawnByTheApp() {
        assertNull(DrawnPush.from(data("category" to "agent_completed")))
        val drawn = DrawnPush.from(data("title" to "Approve?", "body" to "Send the email", "tag" to "t1", "actions" to "brief_approval", "briefId" to "b1"))
        assertEquals(DrawnPush("Approve?", "Send the email", "t1", PushActions.BriefApproval("b1")), drawn)
    }

    private val target = PendingActionTarget("quest-1", 1700)

    private class FakePendingActions(var outcome: PendingActionOutcome) : com.bike4mind.kit.approvals.PendingActionApi {
        val answered = mutableListOf<Pair<PendingActionTarget, PendingActionDecision>>()

        override suspend fun respond(target: PendingActionTarget, decision: PendingActionDecision): PendingActionOutcome {
            answered += target to decision
            return outcome
        }
    }

    private class FakeBriefs(var brief: () -> Brief) : BriefApi {
        override suspend fun brief(id: String): Brief = brief()
        override suspend fun compose(): Brief = error("unused")
        override suspend fun list(): List<Brief> = error("unused")
        override suspend fun followUp(transcript: String, timeZone: String?): Brief = error("unused")
        override suspend fun editDecision(briefId: String, decisionId: String, edit: BriefDecisionEdit): BriefDecision = error("unused")
        override suspend fun resolveDecision(briefId: String, decisionId: String, outcome: BriefDecisionOutcome): BriefDecision = error("unused")
    }

    private fun brief(vararg decisions: BriefDecision) =
        Brief("brief-1", BriefStatus.READY, createdAt = null, periodStart = null, periodEnd = null, decisions = decisions.toList())

    private val approvalDecision = BriefDecision("d1", "Send the email", approval = BriefApprovalRef("quest-2", "session-2", 42))

    @Test
    fun anApprovalIsAnsweredAsNamed() = runTest {
        val api = FakePendingActions(PendingActionOutcome.Answered(PendingActionResult(PendingActionDecision.DENY)))
        val answer = NotificationAnswerer(api, FakeBriefs { error("not fetched") }).answer(PushActions.Approval(target), PendingActionDecision.DENY)

        assertEquals(listOf(target to PendingActionDecision.DENY), api.answered)
        assertEquals(NotificationAnswer.Answered(PendingActionResult(PendingActionDecision.DENY)), answer)
    }

    @Test
    fun aRefusedAnswerSaysWhy() = runTest {
        val api = FakePendingActions(PendingActionOutcome.Failed(PendingActionFailure.Expired))
        val answer = NotificationAnswerer(api, FakeBriefs { error("not fetched") }).answer(PushActions.Approval(target), PendingActionDecision.APPROVE)
        assertEquals(NotificationAnswer.Failed(PendingActionDecision.APPROVE, PendingActionFailure.Expired), answer)
    }

    @Test
    fun aBriefIsReFetchedAndItsOneApprovalAnswered() = runTest {
        val api = FakePendingActions(PendingActionOutcome.Answered(PendingActionResult(PendingActionDecision.APPROVE)))
        NotificationAnswerer(api, FakeBriefs { brief(approvalDecision) }).answer(PushActions.BriefApproval("brief-1"), PendingActionDecision.APPROVE)
        assertEquals(listOf(PendingActionTarget("quest-2", 42) to PendingActionDecision.APPROVE), api.answered)
    }

    @Test
    fun aBriefThatNoLongerHoldsOneApprovalOpensInstead() = runTest {
        val api = FakePendingActions(PendingActionOutcome.Answered(PendingActionResult(PendingActionDecision.APPROVE)))
        val second = BriefDecision("d2", "Reply to Sam")
        for (changed in listOf(brief(approvalDecision, second), brief(second), brief())) {
            val answer = NotificationAnswerer(api, FakeBriefs { changed }).answer(PushActions.BriefApproval("brief-1"), PendingActionDecision.APPROVE)
            assertEquals(NotificationAnswer.OpenBrief("brief-1"), answer)
        }
        assertEquals(emptyList(), api.answered)
    }

    @Test
    fun aBriefThatCannotBeReadIsReportedAsAFailure() = runTest {
        val api = FakePendingActions(PendingActionOutcome.Answered(PendingActionResult(PendingActionDecision.DENY)))
        val cases = listOf(
            IOException("offline") to PendingActionFailure.Offline,
            ApiException(401) to PendingActionFailure.SignedOut,
            ApiException(404) to PendingActionFailure.NotFound,
            ApiException(503) to PendingActionFailure.ServerError,
            ApiException(429) to PendingActionFailure.RateLimited,
            ApiException(409) to PendingActionFailure.AlreadyResolved,
            ApiException(403) to PendingActionFailure.Refused(null),
            UpgradeRequiredException(ClientUpgradeNotice(null)) to PendingActionFailure.UpgradeRequired,
            IllegalStateException("unexpected") to PendingActionFailure.Unavailable,
        )
        for ((thrown, expected) in cases) {
            val answer = NotificationAnswerer(api, FakeBriefs { throw thrown }).answer(PushActions.BriefApproval("brief-1"), PendingActionDecision.DENY)
            assertEquals(NotificationAnswer.Failed(PendingActionDecision.DENY, expected), answer)
        }
    }

    @Test
    fun aCancelledReadIsNotTurnedIntoAnAnswer() = runTest {
        val api = FakePendingActions(PendingActionOutcome.Answered(PendingActionResult(PendingActionDecision.DENY)))
        assertFailsWith<CancellationException> {
            NotificationAnswerer(api, FakeBriefs { throw CancellationException("gone") }).answer(PushActions.BriefApproval("brief-1"), PendingActionDecision.DENY)
        }
    }

    @Test
    fun aBriefApprovalTheServerRefusesSaysWhy() = runTest {
        val api = FakePendingActions(PendingActionOutcome.Failed(PendingActionFailure.Replaced))
        val answer = NotificationAnswerer(api, FakeBriefs { brief(approvalDecision) }).answer(PushActions.BriefApproval("brief-1"), PendingActionDecision.APPROVE)
        assertEquals(NotificationAnswer.Failed(PendingActionDecision.APPROVE, PendingActionFailure.Replaced), answer)
    }

    @Test
    fun aPushWithoutAUsableBriefOrTitleIsNotDrawnWithButtons() {
        assertNull(PushActions.from(data("actions" to "brief_approval", "briefId" to "../b")))
        assertNull(PushActions.from(data("actions" to "brief_approval")))
        assertNull(DrawnPush.from(data("title" to "  ", "body" to "x")))
        assertEquals("", DrawnPush.from(data("title" to "Approve?"))?.body)
    }

    @Test
    fun aResolvedApprovalIsDrawnWithoutButtons() {
        val drawn = DrawnPush.from(data("title" to "Approval handled", "body" to "This request was denied.", "tag" to "t1", "approvalResolved" to "denied"))
        assertEquals(DrawnPush("Approval handled", "This request was denied.", "t1", actions = null, resolved = true), drawn)
    }
}
