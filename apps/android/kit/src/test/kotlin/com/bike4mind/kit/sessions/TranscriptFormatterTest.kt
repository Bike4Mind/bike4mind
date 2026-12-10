package com.bike4mind.kit.sessions

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.test.runTest

class TranscriptFormatterTest {
    private fun quest(
        prompt: String? = "Hi",
        reply: String? = "Hello",
        status: QuestStatus = QuestStatus.DONE,
        type: String? = null,
        pendingAction: PendingAction? = null,
    ) = Quest("q", "s", prompt, reply, status, type, null, pendingAction)

    @Test
    fun headingThenLabelledSectionsInOrder() {
        val text = TranscriptFormatter.format("Trip", listOf(quest("One", "A"), quest("Two", "B")), partial = false)
        assertEquals("# Trip\n\nYou:\n\nOne\n\nAssistant:\n\nA\n\nYou:\n\nTwo\n\nAssistant:\n\nB", text)
    }

    @Test
    fun aBlankOrMultiLineTitleIsNormalized() {
        assertEquals("# Untitled", TranscriptFormatter.format("  \n ", emptyList(), partial = false))
        assertEquals("# Road trip", TranscriptFormatter.format(" Road\n  trip ", emptyList(), partial = false))
    }

    @Test
    fun repliesWithNothingToShareAreLeftOutButTheirPromptStays() {
        val text = TranscriptFormatter.format(
            "T",
            listOf(
                quest("empty", "  "),
                quest("none", null),
                quest("failed", "partial", status = QuestStatus.STOPPED),
                quest("errored", "boom", type = "error"),
            ),
            partial = false,
        )
        assertEquals("# T\n\nYou:\n\nempty\n\nYou:\n\nnone\n\nYou:\n\nfailed\n\nYou:\n\nerrored", text)
    }

    @Test
    fun turnsStillInFlightOrAwaitingApprovalAreLeftOutWhole() {
        val action = PendingAction("tool", emptyMap(), 0L)
        val text = TranscriptFormatter.format(
            "T",
            listOf(
                quest("running", "so far", status = QuestStatus.RUNNING),
                quest("pending", null, status = QuestStatus.PENDING),
                quest("unknown", "x", status = QuestStatus.UNKNOWN),
                quest("parked", "x", pendingAction = action),
            ),
            partial = false,
        )
        assertEquals("# T", text)
    }

    @Test
    fun fencedCodeIsKeptByteForByte() {
        val reply = "Run:\n\n```kotlin\nval a = \"x\"  \n\tprintln(a)\n```\n\nDone."
        val text = TranscriptFormatter.format("T", listOf(quest("code?", reply)), partial = false)
        assertTrue(text.endsWith("Assistant:\n\n$reply"))
    }

    @Test
    fun anUnclosedFenceIsClosedWithItsOwnMarker() {
        assertEquals("```py\nx = 1\n```", TranscriptFormatter.closingOpenFence("```py\nx = 1"))
        assertEquals("~~~~\nx\n~~~~", TranscriptFormatter.closingOpenFence("~~~~\nx"))
        assertEquals("````\n```\nx\n````", TranscriptFormatter.closingOpenFence("````\n```\nx"))
        assertEquals("```\nx\n```", TranscriptFormatter.closingOpenFence("```\nx\n```"))
        assertEquals("    ```\nx", TranscriptFormatter.closingOpenFence("    ```\nx"))
        val text = TranscriptFormatter.format("T", listOf(quest("a", "```\ncut"), quest("b", "c")), partial = false)
        assertEquals("# T\n\nYou:\n\na\n\nAssistant:\n\n```\ncut\n```\n\nYou:\n\nb\n\nAssistant:\n\nc", text)
    }

    @Test
    fun thePartialLineFollowsTheHeadingOnlyWhenPartial() {
        val partial = TranscriptFormatter.format("T", listOf(quest()), partial = true)
        assertEquals("# T\n\n${TranscriptFormatter.PARTIAL_NOTE}\n\nYou:\n\nHi\n\nAssistant:\n\nHello", partial)
        assertFalse(TranscriptFormatter.PARTIAL_NOTE in TranscriptFormatter.format("T", listOf(quest()), partial = false))
    }

    @Test
    fun goingOverTheCharacterCapDropsLaterSectionsAndMarksPartial() {
        val quests = listOf(quest("first", "a".repeat(40)), quest("second", "b".repeat(40)))
        val text = TranscriptFormatter.format("T", quests, partial = false, maxChars = 120)
        assertTrue(text.length <= 120)
        assertTrue(TranscriptFormatter.PARTIAL_NOTE in text)
        assertTrue("first" in text)
        assertFalse("second" in text)
    }

    @Test
    fun shareableReplyMatchesTheExportRule() {
        assertEquals("Hello", quest().shareableReply)
        assertNull(quest(status = QuestStatus.RUNNING).shareableReply)
        assertNull(quest(status = QuestStatus.STOPPED).shareableReply)
        assertNull(quest(reply = " \n").shareableReply)
        assertNull(quest(pendingAction = PendingAction("tool", emptyMap(), 0L)).shareableReply)
    }

    @Test
    fun collectPagesFollowsTheCursorUntilItEnds() = runTest {
        val pages = mapOf(null to (listOf(1, 2) to "c1"), "c1" to (listOf(3) to "c2"), "c2" to (listOf(4) to null))
        assertEquals(CollectedPages(listOf(1, 2, 3, 4), partial = false), collectPages(20) { pages.getValue(it) })
        assertEquals(CollectedPages(listOf(1, 2), partial = false), collectPages(20) { listOf(1, 2) to null })
        assertEquals(CollectedPages(emptyList<Int>(), partial = false), collectPages(20) { emptyList<Int>() to null })
    }

    @Test
    fun collectPagesStopsAtTheCapAndMarksPartial() = runTest {
        val seen = mutableListOf<String?>()
        val result = collectPages(2) { cursor -> seen += cursor; listOf(seen.size) to "next${seen.size}" }
        assertEquals(CollectedPages(listOf(1, 2), partial = true), result)
        assertEquals(listOf(null, "next1"), seen)
    }
}
