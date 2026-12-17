package com.bike4mind.app.ui

import android.content.ClipboardManager
import android.content.Context
import android.content.ContextWrapper
import android.content.Intent
import android.os.TransactionTooLargeException
import androidx.compose.ui.platform.ClipEntry
import androidx.compose.ui.platform.Clipboard
import androidx.compose.ui.platform.NativeClipboard
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.SemanticsNodeInteraction
import androidx.compose.ui.test.assertCountEquals
import androidx.compose.ui.test.hasAnyDescendant
import androidx.compose.ui.test.hasTestTag
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.longClick
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performTouchInput
import com.bike4mind.app.R
import com.bike4mind.kit.chat.ChatState
import com.bike4mind.kit.sessions.Quest
import com.bike4mind.kit.sessions.QuestStatus
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [36])
class MessageActionsTest {
    @get:Rule
    val compose = createComposeRule()

    private val app get() = RuntimeEnvironment.getApplication()
    private val hasActions = SemanticsMatcher.keyIsDefined(SemanticsActions.CustomActions)

    private fun show(reply: String = "Here is `code`.", status: QuestStatus = QuestStatus.DONE, prompt: String = "Hi") =
        compose.setContent {
            B4MTheme { Turn(Quest("q1", "s1", prompt, reply, status, type = null, errorCode = null), ChatState(sessionId = "s1")) { _, _ -> } }
        }

    private fun actionsOf(tag: String): SemanticsNodeInteraction = compose.onNode(hasActions and hasAnyDescendant(hasTestTag(tag)))

    private fun SemanticsNodeInteraction.labels() =
        fetchSemanticsNode().config[SemanticsActions.CustomActions].map { it.label }

    private fun SemanticsNodeInteraction.invoke(label: String) = compose.runOnIdle {
        fetchSemanticsNode().config[SemanticsActions.CustomActions].first { it.label == label }.action()
    }

    @Test
    fun longPressOnAFinishedReplyOpensTheMenu() {
        show()
        compose.onNodeWithTag("message-assistant").performTouchInput { longClick() }
        compose.onNodeWithTag("message-menu-copy").assertExists()
        compose.onNodeWithTag("message-menu-share").assertExists()
    }

    @Test
    fun aStreamingReplyHasNoMenuAndNoActions() {
        show(reply = "Partial answer so f", status = QuestStatus.RUNNING)
        compose.onNodeWithTag("message-assistant").performTouchInput { longClick() }
        compose.onAllNodesWithTag("message-menu-copy").assertCountEquals(0)
        compose.onAllNodes(hasActions and hasAnyDescendant(hasTestTag("message-assistant"))).assertCountEquals(0)
    }

    @Test
    fun promptAndFinishedReplyExposeCopyAndShareToAccessibility() {
        show()
        assertEquals(listOf("Copy", "Share"), actionsOf("message-user").labels())
        assertEquals(listOf("Copy", "Share"), actionsOf("message-assistant").labels())
    }

    @Test
    fun copyPutsTheExactReplyOnTheClipboard() {
        val reply = "Run:\n\n```sh\necho \"hi\"\n```"
        show(reply = reply)
        compose.onNodeWithTag("message-assistant").performTouchInput { longClick() }
        compose.onNodeWithTag("message-menu-copy").performClick()
        compose.waitForIdle()
        val clipboard = app.getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
        assertEquals(reply, clipboard.primaryClip!!.getItemAt(0).text.toString())
    }

    @Test
    fun copyFromAccessibilityCopiesThePrompt() {
        show(prompt = "What is **this**?")
        actionsOf("message-user").invoke("Copy")
        compose.waitForIdle()
        val clipboard = app.getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
        assertEquals("What is **this**?", clipboard.primaryClip!!.getItemAt(0).text.toString())
    }

    @Test
    fun shareOpensAPlainTextChooserWithTheReply() {
        show(reply = "Share me")
        actionsOf("message-assistant").invoke("Share")
        val chooser = shadowOf(app).nextStartedActivity
        assertEquals(Intent.ACTION_CHOOSER, chooser.action)
        @Suppress("DEPRECATION")
        val send = chooser.getParcelableExtra<Intent>(Intent.EXTRA_INTENT)!!
        assertEquals(Intent.ACTION_SEND, send.action)
        assertEquals("text/plain", send.type)
        assertEquals("Share me", send.getStringExtra(Intent.EXTRA_TEXT))
    }

    @Test
    fun longPressOnAReplyWithALinkStillOpensTheMenu() {
        show(reply = "See [the docs](https://example.com/docs) for more.")
        compose.onNodeWithTag("message-assistant").performTouchInput { longClick() }
        compose.onNodeWithTag("message-menu-copy").assertExists()
    }

    @Test
    fun selectTextHandsLongPressToTheSelectionUntilDone() {
        show()
        compose.onNodeWithTag("message-assistant").performTouchInput { longClick() }
        compose.onNodeWithTag("message-menu-select").performClick()
        compose.onNodeWithTag("message-selection").assertExists()
        compose.onNodeWithTag("message-assistant").performTouchInput { longClick() }
        compose.onAllNodesWithTag("message-menu-copy").assertCountEquals(0)
        assertEquals(listOf("Copy", "Share"), actionsOf("message-assistant").labels())

        compose.onNodeWithTag("message-select-done").performClick()
        compose.onAllNodesWithTag("message-selection").assertCountEquals(0)
        compose.onAllNodesWithTag("message-select-done").assertCountEquals(0)
        compose.onNodeWithTag("message-assistant").performTouchInput { longClick() }
        compose.onNodeWithTag("message-menu-copy").assertExists()
    }

    @Test
    fun onlyTheReplyMenuOffersSelectText() {
        show()
        compose.onNodeWithTag("message-user").performTouchInput { longClick() }
        compose.onNodeWithTag("message-menu-copy").assertExists()
        compose.onAllNodesWithTag("message-menu-select").assertCountEquals(0)
    }

    @Test
    fun aLegacyReplyWithNoStatusOffersCopyAndShare() {
        show(status = QuestStatus.LEGACY)
        assertEquals(listOf("Copy", "Share"), actionsOf("message-assistant").labels())
    }

    @Test
    fun aLegacyTurnWithNoReplyYetStillShowsThePendingIndicator() {
        show(reply = "", status = QuestStatus.LEGACY)
        compose.onNodeWithTag("message-pending").assertExists()
    }

    private val tooLarge = RuntimeException(TransactionTooLargeException())

    private fun refusingActions(problems: MutableList<String>, clipboard: Clipboard = RefusingClipboard(tooLarge)) =
        MessageActions(
            object : ContextWrapper(app) {
                override fun startActivity(intent: Intent?) = throw tooLarge
            },
            clipboard,
            CoroutineScope(Dispatchers.Unconfined),
        ) { problems += it }

    @Test
    fun aShareTheSystemRefusesBecomesAMessageNotACrash() {
        val problems = mutableListOf<String>()
        refusingActions(problems).share("x".repeat(10))
        assertEquals(listOf(app.getString(R.string.message_too_large)), problems)
    }

    @Test
    fun aCopyTheSystemRefusesBecomesAMessageNotACrash() {
        val problems = mutableListOf<String>()
        refusingActions(problems).copy("x".repeat(10))
        assertEquals(listOf(app.getString(R.string.message_too_large)), problems)
    }

    @Test
    fun anUnrelatedShareFailureIsNotReportedAsTooLarge() {
        val problems = mutableListOf<String>()
        val actions = MessageActions(
            object : ContextWrapper(app) {
                override fun startActivity(intent: Intent?) = throw SecurityException("denied")
            },
            RefusingClipboard(tooLarge),
            CoroutineScope(Dispatchers.Unconfined),
        ) { problems += it }
        assertThrows(SecurityException::class.java) { actions.share("x") }
        assertEquals(emptyList<String>(), problems)
    }

    private class RefusingClipboard(private val failure: RuntimeException) : Clipboard {
        override val nativeClipboard: NativeClipboard
            get() = RuntimeEnvironment.getApplication().getSystemService(ClipboardManager::class.java)

        override suspend fun getClipEntry(): ClipEntry? = null

        override suspend fun setClipEntry(clipEntry: ClipEntry?) = throw failure
    }
}
