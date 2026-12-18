package com.bike4mind.app.ui

import android.content.Intent
import android.content.pm.ActivityInfo
import android.content.pm.ResolveInfo
import android.net.Uri
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.test.assertContentDescriptionEquals
import androidx.compose.ui.test.assertCountEquals
import androidx.compose.ui.test.assertIsEnabled
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.hasAnyAncestor
import androidx.compose.ui.test.hasTestTag
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performFirstLinkClick
import androidx.compose.ui.text.LinkAnnotation
import com.bike4mind.kit.chat.ChatState
import com.bike4mind.kit.chat.FailedSend
import com.bike4mind.kit.chat.MarkdownInline
import com.bike4mind.kit.sessions.Quest
import com.bike4mind.kit.sessions.QuestStatus
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [36])
class ChatTurnTest {
    @get:Rule
    val compose = createComposeRule()

    private fun quest(prompt: String?, reply: String?, status: QuestStatus = QuestStatus.DONE) =
        Quest("q1", "s1", prompt, reply, status, type = null, errorCode = null)

    private fun show(turn: Quest, chat: ChatState = ChatState(sessionId = "s1"), onRetry: () -> Unit = {}) = compose.setContent {
        B4MTheme { Turn(turn, chat, onRetry = onRetry) { _, _ -> } }
    }

    private fun failedTurn(prompt: String? = "Hi") = Quest("q1", "s1", prompt, null, QuestStatus.STOPPED, type = null, errorCode = null)

    private fun inAssistant(text: String) = hasText(text, substring = true) and hasAnyAncestor(hasTestTag("message-assistant"))

    @Test
    fun aReplyRendersHeadingsListsAndCodeAsTheirOwnNodes() {
        show(quest("Explain", "# Setup\n- first step\n- second step\n```sh\nmake build\n```\nAll **done**."))

        compose.onNodeWithTag("message-assistant").assertExists()
        compose.onNodeWithTag("message-heading").assertExists()
        compose.onAllNodesWithTag("message-list-item").assertCountEquals(2)
        compose.onNodeWithTag("message-code-block").assertExists()
        compose.onNode(inAssistant("make build")).assertExists()
        compose.onNode(inAssistant("All done.")).assertExists()
        compose.onAllNodes(inAssistant("```")).assertCountEquals(0)
        compose.onAllNodes(inAssistant("# Setup")).assertCountEquals(0)
    }

    @Test
    fun thePromptIsAPlainBubbleAndTheReplyIsMarkdown() {
        show(quest("# not a heading **raw**", "**bold** reply"))

        compose.onNodeWithTag("message-user").assertExists()
        compose.onNodeWithTag("message-assistant").assertExists()
        compose.onNode(hasText("# not a heading **raw**") and hasAnyAncestor(hasTestTag("message-user"))).assertExists()
        compose.onAllNodesWithTag("message-heading").assertCountEquals(0)
        compose.onNode(inAssistant("bold reply")).assertExists()
    }

    @Test
    fun aPendingTurnWithoutTextShowsTheIndicator() {
        compose.mainClock.autoAdvance = false
        show(quest("Hi", null, QuestStatus.PENDING))
        compose.mainClock.advanceTimeBy(500)

        compose.onNodeWithTag("message-pending").assertExists().assertContentDescriptionEquals("Generating a reply")
        compose.onAllNodesWithTag("message-assistant").assertCountEquals(0)
    }

    @Test
    fun aSettledOrStreamingTurnHasNoIndicator() {
        compose.mainClock.autoAdvance = false
        show(quest("Hi", "Partial", QuestStatus.RUNNING))
        compose.mainClock.advanceTimeBy(500)

        compose.onAllNodesWithTag("message-pending").assertCountEquals(0)
        compose.onNodeWithTag("message-assistant").assertExists()
    }

    @Test
    fun aDoneTurnWithoutAReplyHasNoIndicator() {
        show(quest("Hi", null, QuestStatus.DONE))

        compose.onAllNodesWithTag("message-pending").assertCountEquals(0)
    }

    @Test
    fun aFailedTurnRetriesOnceThroughTheCallback() {
        var retries = 0
        show(failedTurn(), onRetry = { retries++ })

        compose.onNodeWithTag("chat-failed-turn").assertExists()
        compose.onNode(hasText("The reply failed.") and hasAnyAncestor(hasTestTag("chat-failed-turn"))).assertExists()
        compose.onAllNodesWithTag("message-pending").assertCountEquals(0)
        compose.onNodeWithTag("chat-failed-turn-retry-btn").assertIsEnabled().performClick()

        assertEquals(1, retries)
    }

    @Test
    fun aFailedTurnRetryIsDisabledWhileSending() {
        var retries = 0
        show(failedTurn(), chat = ChatState(sessionId = "s1", sending = true), onRetry = { retries++ })

        compose.onNodeWithTag("chat-failed-turn-retry-btn").assertIsNotEnabled().performClick()

        assertEquals(0, retries)
    }

    @Test
    fun aFailedTurnOffersNoRetryOnceRetriedOrWithoutAPrompt() {
        var state by mutableStateOf(failedTurn() to ChatState(sessionId = "s1", retriedTurnIds = setOf("q1")))
        compose.setContent { B4MTheme { Turn(state.first, state.second) { _, _ -> } } }

        compose.onNodeWithTag("chat-failed-turn").assertExists()
        compose.onAllNodesWithTag("chat-failed-turn-retry-btn").assertCountEquals(0)

        state = failedTurn(prompt = null) to ChatState(sessionId = "s1")
        compose.waitForIdle()
        compose.onNodeWithTag("chat-failed-turn").assertExists()
        compose.onAllNodesWithTag("chat-failed-turn-retry-btn").assertCountEquals(0)
    }

    @Test
    fun aFailedSendKeepsItsTagsAndRetries() {
        var retries = 0
        compose.setContent {
            B4MTheme { FailedSendRow(FailedSend("failed-1", "Hello", emptyList()), retryEnabled = true) { retries++ } }
        }

        compose.onNodeWithTag("chat-failed-send").assertExists()
        compose.onNode(hasText("Hello") and hasTestTag("message-failed")).assertExists()
        compose.onNodeWithTag("chat-failed-send-retry-btn").performClick()

        assertEquals(1, retries)
    }

    @Test
    fun aReplyLinkTappedInATurnOpensInTheBrowser() {
        val app = RuntimeEnvironment.getApplication()
        val probe = Intent(Intent.ACTION_VIEW, Uri.parse("https://example.com")).addCategory(Intent.CATEGORY_BROWSABLE)
        val browser = ResolveInfo().apply { activityInfo = ActivityInfo().apply { packageName = "com.example.browser"; name = "Browser" } }
        shadowOf(app.packageManager).addResolveInfoForIntent(probe, browser)
        show(quest(prompt = "Docs?", reply = "See [the docs](https://example.com/docs)."))

        compose.onNode(inAssistant("See the docs")).performFirstLinkClick()

        val opened = shadowOf(app).nextStartedActivity
        assertEquals(Uri.parse("https://example.com/docs"), opened.data)
        assertEquals("com.example.browser", opened.`package`)
    }

    @Test
    fun aFailedAgentRunTurnOffersNoRetry() {
        show(failedTurn(), ChatState(sessionId = "s1", agentRunTurnIds = setOf("q1")))

        compose.onNodeWithTag("chat-failed-turn").assertExists()
        compose.onAllNodesWithTag("chat-failed-turn-retry-btn").assertCountEquals(0)
    }

    @Test
    fun anAllowedLinkOpensOnceThroughTheCallback() {
        val opened = mutableListOf<String>()
        val text = inlineText(MarkdownInline.parse("See [the docs](https://example.com/docs)."), Color.Blue, Color.White) { opened += it }

        val links = text.getLinkAnnotations(0, text.length)
        assertEquals(1, links.size)
        assertEquals("the docs", text.substring(links[0].start, links[0].end))
        val link = links[0].item as LinkAnnotation.Clickable
        link.linkInteractionListener!!.onClick(link)

        assertEquals(listOf("https://example.com/docs"), opened)
    }

    @Test
    fun aDisallowedLinkIsOnlyItsLabel() {
        listOf("javascript:alert(1)", "intent://x#Intent;end", "file:///etc/hosts", "mailto:a@example.com", "https:///x").forEach { url ->
            val text = inlineText(MarkdownInline.parse("[tap me]($url)"), Color.Blue, Color.White) { error("opened $url") }
            assertEquals("tap me", text.text)
            assertTrue(url, text.getLinkAnnotations(0, text.length).isEmpty())
        }
    }
}
