package com.bike4mind.app.ui

import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.material3.Text
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.assert
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNode
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performImeAction
import androidx.compose.ui.text.input.TextFieldValue
import com.bike4mind.kit.approvals.ApprovalCardState
import com.bike4mind.kit.approvals.PendingActionFailure
import com.bike4mind.kit.capture.CaptureFailure
import com.bike4mind.kit.capture.ComposerAttachment
import com.bike4mind.kit.sessions.PendingAction
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [36])
class AccessibilitySemanticsTest {
    @get:Rule
    val compose = createComposeRule()

    private fun liveRegion(mode: LiveRegionMode) = SemanticsMatcher.expectValue(SemanticsProperties.LiveRegion, mode)

    @Test
    fun aSettingsActionRowIsAButtonThatNamesItsAction() {
        var clicks = 0
        compose.setContent {
            B4MTheme {
                SettingsActionRow(
                    headline = { Text("Sign out") },
                    supporting = { Text("Server") },
                    actionLabel = "sign out",
                    tag = "settings-row",
                ) { clicks++ }
            }
        }

        val row = compose.onNodeWithTag("settings-row")
        row.assert(SemanticsMatcher.expectValue(SemanticsProperties.Role, Role.Button))
        assertEquals("sign out", row.fetchSemanticsNode().config[SemanticsActions.OnClick].label)
        row.performClick()
        assertEquals(1, clicks)
    }

    @Test
    fun aNoticeIsPoliteByDefaultAndAssertiveWhenAsked() {
        compose.setContent {
            B4MTheme {
                Row {
                    Notice(title = "Nothing here yet", body = null, tag = "notice-polite")
                    Notice(title = "Could not load", body = null, tag = "notice-assertive", liveRegion = LiveRegionMode.Assertive)
                }
            }
        }

        compose.onNodeWithText("Nothing here yet").assert(liveRegion(LiveRegionMode.Polite))
        compose.onNodeWithText("Could not load").assert(liveRegion(LiveRegionMode.Assertive))
    }

    // Compose reports a live-region change only for a node already in the accessibility tree, so the message must
    // land on the same, non-empty node that was there before it.
    @Test
    fun aLiveRegionTextIsOnScreenBeforeItsMessageArrives() {
        var message by mutableStateOf<String?>(null)
        compose.setContent { B4MTheme { Column { LiveRegionText(message, LiveRegionMode.Assertive) } } }
        val before = compose.onNode(liveRegion(LiveRegionMode.Assertive)).fetchSemanticsNode()
        assertTrue(before.boundsInRoot.height > 0f)
        assertFalse(before.config.contains(SemanticsProperties.Text))

        message = "Could not send"

        val after = compose.onNodeWithText("Could not send").assert(liveRegion(LiveRegionMode.Assertive)).fetchSemanticsNode()
        assertEquals(before.id, after.id)
    }

    @Test
    fun anAttachmentThatFailsToUploadIsAnnouncedOnTheNodeThatShowedItsProgress() {
        var phase by mutableStateOf<ComposerAttachment.Phase>(ComposerAttachment.Phase.Uploading)
        compose.setContent {
            B4MTheme { AttachmentList(listOf(ComposerAttachment("a1", "photo.jpg", "image/jpeg", phase)), onRemove = {}, onRetry = {}) }
        }
        val status = compose.onNodeWithTag("composer-attachment-status")
        status.assert(liveRegion(LiveRegionMode.Polite))
        val before = status.fetchSemanticsNode().id

        phase = ComposerAttachment.Phase.Failed(CaptureFailure.Offline)

        status.assert(liveRegion(LiveRegionMode.Assertive))
        assertEquals(before, status.fetchSemanticsNode().id)
    }

    @Test
    fun aFailedApprovalIsAnnouncedAssertivelyAndAnOpenOnePolitely() {
        val action = PendingAction("create_issue", mapOf("title" to "Bug"), System.currentTimeMillis())
        var state by mutableStateOf<ApprovalCardState>(ApprovalCardState.Open)
        compose.setContent { ApprovalCard(action, state) {} }
        compose.onNodeWithTag("message-approval-status").assert(liveRegion(LiveRegionMode.Polite))

        state = ApprovalCardState.Failed(PendingActionFailure.Offline)
        compose.onNodeWithTag("message-approval-status").assert(liveRegion(LiveRegionMode.Assertive))
    }

    private fun showComposer(canSend: Boolean, sends: MutableList<String>) = compose.setContent {
        var draft by remember { mutableStateOf(TextFieldValue("Hello")) }
        B4MTheme {
            Row {
                ComposerInput(
                    draft = draft,
                    onDraftChange = { draft = it },
                    placeholder = "Message",
                    canSend = canSend,
                    onSend = { sends += draft.text },
                )
            }
        }
    }

    @Test
    fun theKeyboardSendKeySendsOnceWhenSendingIsAllowed() {
        val sends = mutableListOf<String>()
        showComposer(canSend = true, sends)

        compose.onNodeWithTag("chat-composer-field").performImeAction()

        assertEquals(listOf("Hello"), sends)
    }

    @Test
    fun theKeyboardSendKeyAndTheButtonDoNothingWhenSendingIsNotAllowed() {
        val sends = mutableListOf<String>()
        showComposer(canSend = false, sends)

        compose.onNodeWithTag("chat-composer-field").performImeAction()
        compose.onNodeWithTag("chat-composer-send").performClick()

        assertEquals(emptyList<String>(), sends)
    }

    @Test
    fun theSendButtonSendsOnceWhenSendingIsAllowed() {
        val sends = mutableListOf<String>()
        showComposer(canSend = true, sends)

        compose.onNodeWithTag("chat-composer-send").performClick()

        assertEquals(listOf("Hello"), sends)
    }
}
