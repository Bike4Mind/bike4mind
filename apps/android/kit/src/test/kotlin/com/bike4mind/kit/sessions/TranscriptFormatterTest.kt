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
                quest("errored", "boom", type = "error"),
                quest("system", "note", type = "system"),
                quest("oob", "aside", type = "oob"),
            ),
            partial = false,
        )
        assertEquals(
            "# T\n\nYou:\n\nempty\n\nYou:\n\nnone\n\nYou:\n\nerrored\n\nYou:\n\nsystem\n\nYou:\n\noob",
            text,
        )
    }

    @Test
    fun stoppedLegacyAndParkedTurnsAreExportedWithTheirReply() {
        val action = PendingAction("tool", emptyMap(), 0L)
        val text = TranscriptFormatter.format(
            "T",
            listOf(
                quest("stopped", "half", status = QuestStatus.STOPPED),
                quest("old", "kept", status = QuestStatus.LEGACY),
                quest("parked", "asked", pendingAction = action),
                quest("spoken", "heard", type = "voice_transcript"),
            ),
            partial = false,
        )
        assertEquals(
            "# T\n\nYou:\n\nstopped\n\nAssistant:\n\nhalf\n\nYou:\n\nold\n\nAssistant:\n\nkept" +
                "\n\nYou:\n\nparked\n\nAssistant:\n\nasked\n\nYou:\n\nspoken\n\nAssistant:\n\nheard",
            text,
        )
    }

    @Test
    fun turnsStillInFlightAreLeftOutWhole() {
        val text = TranscriptFormatter.format(
            "T",
            listOf(
                quest("running", "so far", status = QuestStatus.RUNNING),
                quest("pending", null, status = QuestStatus.PENDING),
                quest("unknown", "x", status = QuestStatus.UNKNOWN),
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
    fun inlineCodeAtTheStartOfALineIsNotAFence() {
        assertEquals("```npm test``` runs it.", TranscriptFormatter.closingOpenFence("```npm test``` runs it."))
        assertEquals("~~~x~~~\ny\n~~~", TranscriptFormatter.closingOpenFence("~~~x~~~\ny"))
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
        assertNull(quest(status = QuestStatus.UNKNOWN).shareableReply)
        assertNull(quest(type = "system").shareableReply)
        assertNull(quest(reply = " \n").shareableReply)
        assertEquals("Hello", quest(status = QuestStatus.STOPPED).shareableReply)
        assertEquals("Hello", quest(status = QuestStatus.LEGACY).shareableReply)
        assertEquals("Hello", quest(pendingAction = PendingAction("tool", emptyMap(), 0L)).shareableReply)
    }

    @Test
    fun theDefaultCapIsTheBinderSafeOne() {
        val text = TranscriptFormatter.format("T", List(30) { quest("p$it", "x".repeat(2_000)) }, partial = false)
        assertTrue(text.length <= TranscriptFormatter.MAX_CHARS)
        assertTrue(TranscriptFormatter.PARTIAL_NOTE in text)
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
