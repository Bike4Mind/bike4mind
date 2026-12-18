package com.bike4mind.app.push

import android.Manifest
import android.app.Notification
import android.app.NotificationManager
import android.content.Intent
import com.bike4mind.app.R
import com.bike4mind.kit.approvals.PendingActionDecision
import com.bike4mind.kit.approvals.PendingActionFailure
import com.bike4mind.kit.approvals.PendingActionResult
import com.bike4mind.kit.approvals.PendingActionTarget
import com.bike4mind.kit.push.NotificationAnswer
import com.bike4mind.kit.push.PushActions
import kotlinx.coroutines.delay
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [36])
class PushNotificationsTest {
    private val app = RuntimeEnvironment.getApplication()
    private val manager = app.getSystemService(NotificationManager::class.java)
    private val target = PendingActionTarget("quest-1", 1700)
    private val data = mapOf("actions" to "approval", "questId" to "quest-1", "pendingActionTs" to "1700", "tag" to "approval:quest-1")

    @Before
    fun setUp() {
        shadowOf(app).grantPermissions(Manifest.permission.POST_NOTIFICATIONS)
        PushNotifications.createChannel(app)
    }

    private fun posted(tag: String = "approval:quest-1"): Notification = manager.activeNotifications.single { it.tag == tag }.notification

    private fun Notification.title() = extras.getCharSequence(Notification.EXTRA_TITLE)?.toString()

    private fun Notification.text() = extras.getCharSequence(Notification.EXTRA_TEXT)?.toString()

    private fun showApproval() = PushNotifications.show(app, "Approve?", "Send the email", "approval:quest-1", data, PushActions.Approval(target))

    private fun request(decision: PendingActionDecision) = NotificationActionReceiver.Request(decision, PushActions.Approval(target), data)

    @Test
    fun approveAsksForAnUnlockAndDenyDoesNot() {
        showApproval()
        val actions = posted().actions.toList()
        assertEquals(listOf(app.getString(R.string.approval_approve), app.getString(R.string.approval_deny)), actions.map { it.title.toString() })
        assertTrue(actions[0].isAuthenticationRequired)
        assertFalse(actions[1].isAuthenticationRequired)
    }

    @Test
    @Config(sdk = [30])
    fun belowApi31ApproveIsLeftToTheApp() {
        showApproval()
        assertEquals(listOf(app.getString(R.string.approval_deny)), posted().actions.map { it.title.toString() })
    }

    @Test
    fun eachButtonCarriesItsDecisionAndThePush() {
        showApproval()
        val requests = posted().actions.map { NotificationActionReceiver.parse(shadowOf(it.actionIntent).savedIntent) }
        assertEquals(listOf(request(PendingActionDecision.APPROVE), request(PendingActionDecision.DENY)), requests)
    }

    @Test
    fun anIntentThatIsNotOurButtonIsIgnored() {
        val unknown = Intent().putExtra(NotificationActionReceiver.EXTRA_DECISION, "maybe")
        data.forEach { (key, value) -> unknown.putExtra(key, value) }
        assertNull(NotificationActionReceiver.parse(unknown))
        assertNull(NotificationActionReceiver.parse(Intent().putExtra(NotificationActionReceiver.EXTRA_DECISION, "deny")))
    }

    @Test
    fun aLockedApproveIsNotSentButALockedDenyIs() = runTest {
        var answered = 0
        val answerer: suspend (PushActions, PendingActionDecision) -> NotificationAnswer = { _, decision ->
            answered++
            NotificationAnswer.Answered(PendingActionResult(decision))
        }
        assertEquals(NotificationAnswer.Locked, NotificationActionReceiver.answer(request(PendingActionDecision.APPROVE), locked = true, answerer = answerer))
        assertEquals(0, answered)
        val denied = NotificationActionReceiver.answer(request(PendingActionDecision.DENY), locked = true, answerer = answerer)
        assertEquals(NotificationAnswer.Answered(PendingActionResult(PendingActionDecision.DENY)), denied)
        val approved = NotificationActionReceiver.answer(request(PendingActionDecision.APPROVE), locked = false, answerer = answerer)
        assertEquals(NotificationAnswer.Answered(PendingActionResult(PendingActionDecision.APPROVE)), approved)
    }

    @Test
    fun aSlowAnswerIsSentNotFailed() = runTest {
        val answer = NotificationActionReceiver.answer(request(PendingActionDecision.APPROVE), locked = false) { _, decision ->
            delay(NotificationActionReceiver.ANSWER_TIMEOUT_MS + 1)
            NotificationAnswer.Answered(PendingActionResult(decision))
        }
        assertEquals(NotificationAnswer.TimedOut(PendingActionDecision.APPROVE), answer)
    }

    @Test
    fun whileAnsweringTheButtonsAreGone() {
        showApproval()
        PushNotifications.showAnswering(app, "approval:quest-1", data, PendingActionDecision.APPROVE)
        assertEquals(app.getString(R.string.notification_approving), posted().title())
        assertNull(posted().actions)
    }

    @Test
    fun eachAnswerReplacesTheNotificationWithHowItEnded() {
        val cases = listOf(
            NotificationAnswer.Answered(PendingActionResult(PendingActionDecision.DENY)) to
                (R.string.approval_denied to app.getString(R.string.notification_denied_body)),
            NotificationAnswer.Answered(PendingActionResult(PendingActionDecision.APPROVE)) to
                (R.string.approval_approved to app.getString(R.string.notification_approved_body)),
            NotificationAnswer.Answered(PendingActionResult(PendingActionDecision.APPROVE, toolSucceeded = false)) to
                (R.string.approval_approved_tool_failed to app.getString(R.string.notification_approved_tool_failed_body)),
            NotificationAnswer.Failed(PendingActionDecision.APPROVE, PendingActionFailure.Offline) to
                (R.string.notification_approve_failed to app.getString(R.string.approval_failed_offline)),
            NotificationAnswer.Failed(PendingActionDecision.DENY, PendingActionFailure.Refused("why")) to
                (R.string.notification_deny_failed to "why"),
            NotificationAnswer.OpenBrief("brief-1") to
                (R.string.notification_open_brief_title to app.getString(R.string.notification_open_brief_body)),
            NotificationAnswer.TimedOut(PendingActionDecision.APPROVE) to
                (R.string.notification_approve_sent to app.getString(R.string.notification_sent_body)),
            NotificationAnswer.Locked to
                (R.string.notification_approve_failed to app.getString(R.string.notification_locked_body)),
        )
        for ((answer, expected) in cases) {
            showApproval()
            PushNotifications.showAnswer(app, "approval:quest-1", data, answer)
            assertEquals(answer.toString(), app.getString(expected.first), posted().title())
            assertEquals(answer.toString(), expected.second, posted().text())
            assertNull(answer.toString(), posted().actions)
        }
    }

    @Test
    fun aResolvedPushKeepsAnAnswerAlreadyShown() {
        showApproval()
        PushNotifications.showAnswer(app, "approval:quest-1", data, NotificationAnswer.Answered(PendingActionResult(PendingActionDecision.DENY)))
        PushNotifications.showResolved(app, "Approval handled", "This request was denied.", "approval:quest-1", data)
        assertEquals(app.getString(R.string.approval_denied), posted().title())
    }

    @Test
    fun aResolvedPushReplacesStaleButtonsSilently() {
        showApproval()
        PushNotifications.showResolved(app, "Approval handled", "This request was approved.", "approval:quest-1", data)
        assertEquals("Approval handled", posted().title())
        assertNull(posted().actions)
    }
}
