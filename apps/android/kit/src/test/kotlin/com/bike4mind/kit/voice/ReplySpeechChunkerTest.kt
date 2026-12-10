package com.bike4mind.kit.voice

import kotlin.test.Test
import kotlin.test.assertEquals

class ReplySpeechChunkerTest {
    @Test
    fun aSentenceIsReleasedOnlyOnceItsTerminatorIsFollowedByWhitespace() {
        val chunker = ReplySpeechChunker()
        assertEquals(emptyList(), chunker.ingest("The capital of France is Paris.", isFinal = false))
        assertEquals(
            listOf("The capital of France is Paris."),
            chunker.ingest("The capital of France is Paris. It", isFinal = false),
        )
    }

    @Test
    fun onlyNewSentencesAreReturnedFromCumulativeText() {
        val chunker = ReplySpeechChunker()
        val first = "The first sentence is long enough. "
        val second = "The second sentence is long too. "
        assertEquals(listOf("The first sentence is long enough."), chunker.ingest(first, isFinal = false))
        assertEquals(emptyList(), chunker.ingest(first, isFinal = false))
        assertEquals(listOf("The second sentence is long too."), chunker.ingest(first + second, isFinal = false))
    }

    @Test
    fun theFinalUpdateFlushesTheTail() {
        val chunker = ReplySpeechChunker()
        assertEquals(emptyList(), chunker.ingest("Short tail", isFinal = false))
        assertEquals(listOf("Short tail"), chunker.ingest("Short tail", isFinal = true))
        assertEquals(emptyList(), chunker.ingest("Short tail", isFinal = true))
    }

    @Test
    fun shortSentencesMergeIntoTheNextOne() {
        val chunker = ReplySpeechChunker()
        val chunks = chunker.ingest("Yes. That works and here is exactly why. ", isFinal = false)
        assertEquals(listOf("Yes. That works and here is exactly why."), chunks)
    }

    @Test
    fun decimalsDoNotEndASentence() {
        val chunker = ReplySpeechChunker()
        val chunks = chunker.ingest("Pi is roughly 3.14159 which is irrational. Next", isFinal = false)
        assertEquals(listOf("Pi is roughly 3.14159 which is irrational."), chunks)
    }

    @Test
    fun anUnclosedCodeFenceHoldsBackUntilItCloses() {
        val chunker = ReplySpeechChunker()
        val open = "Here is the code you asked for:\n```swift\nlet value = 1\n"
        assertEquals(listOf("Here is the code you asked for:"), chunker.ingest(open, isFinal = false))
        assertEquals(
            listOf("Code on screen. That is all of it, really."),
            chunker.ingest(open + "```\nThat is all of it, really.\n", isFinal = false),
        )
    }

    @Test
    fun aRewrittenReplyIsIgnoredUntilItIsStableAgain() {
        val chunker = ReplySpeechChunker()
        chunker.ingest("The first sentence is long enough. ", isFinal = false)
        assertEquals(emptyList(), chunker.ingest("Something else entirely now. ", isFinal = false))
    }

    @Test
    fun aRewrittenFinalReplyStillSpeaksItsTail() {
        val chunker = ReplySpeechChunker()
        chunker.ingest("The first sentence is long enough. ", isFinal = false)
        assertEquals(
            listOf("Then the rewrite ends here."),
            chunker.ingest("The first sentence is long enough. Then the rewrite ends here.", isFinal = true),
        )
    }

    @Test
    fun markdownIsCleanedForSpeech() {
        assertEquals("Title bold and code", SpeechText.clean("## Title\n- **bold** and `code`"))
        assertEquals("See the docs now", SpeechText.clean("See [the docs](https://example.com/x) now"))
        assertEquals("Open link today", SpeechText.clean("Open https://example.com/long/path today"))
        assertEquals("Before Code on screen. after", SpeechText.clean("Before ```a\nb``` after"))
    }

    @Test
    fun questionsExclamationsAndLineBreaksEndASentence() {
        val chunker = ReplySpeechChunker()
        val text = "Have you ever seen the northern lights? They are breathtaking to watch! " +
            "Pack a warm coat for the night\nAnd bring a thermos of tea"
        assertEquals(
            listOf(
                "Have you ever seen the northern lights?",
                "They are breathtaking to watch!",
                "Pack a warm coat for the night",
            ),
            chunker.ingest(text, isFinal = false),
        )
        assertEquals(listOf("And bring a thermos of tea"), chunker.ingest(text, isFinal = true))
    }
}
