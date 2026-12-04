package com.bike4mind.app.ui

import androidx.compose.ui.graphics.Color
import androidx.compose.ui.test.assertCountEquals
import androidx.compose.ui.test.hasAnyAncestor
import androidx.compose.ui.test.hasTestTag
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.text.LinkAnnotation
import com.bike4mind.kit.chat.ChatState
import com.bike4mind.kit.chat.MarkdownInline
import com.bike4mind.kit.sessions.Quest
import com.bike4mind.kit.sessions.QuestStatus
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [36])
class ChatTurnTest {
    @get:Rule
    val compose = createComposeRule()

    private fun quest(prompt: String?, reply: String?, status: QuestStatus = QuestStatus.DONE) =
        Quest("q1", "s1", prompt, reply, status, type = null, errorCode = null)

    private fun show(turn: Quest) = compose.setContent {
        B4MTheme { Turn(turn, ChatState(sessionId = "s1")) { _, _ -> } }
    }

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
