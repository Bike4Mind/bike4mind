package com.bike4mind.kit.voice

/**
 * Turns a streaming reply into sentences worth speaking, so playback starts before the turn completes.
 * Twin of apps/ios B4MKit/Voice/ReplySpeechChunker.swift.
 *
 * A frame's `reply` is the CUMULATIVE text, so the chunker remembers how much it has already handed out
 * and returns only newly completed sentences. A sentence is complete once its terminator is followed by
 * whitespace (the terminator alone could still be the start of "3.14" or "e.g."). The remainder is
 * released by the final update.
 */
class ReplySpeechChunker {
    private var consumed = ""

    /** Newly speakable chunks, cleaned for speech. [isFinal] flushes whatever is left. */
    fun ingest(cumulative: String, isFinal: Boolean): List<String> {
        // A reply that no longer starts with what was already handed out was rewritten (a filtered block
        // vanished); speaking from an unknown offset would repeat or skip text, so wait for a stable update.
        // The final update is that one: resume from the longest prefix the two still share.
        if (!cumulative.startsWith(consumed)) {
            if (!isFinal) return emptyList()
            consumed = consumed.commonPrefixWith(cumulative)
        }
        val rest = cumulative.substring(consumed.length)

        val chunks = mutableListOf<String>()
        var chunkStart = 0
        var index = 0
        while (index < rest.length) {
            val character = rest[index]
            val next = index + 1
            val isBoundary =
                (character in ".!?" && next < rest.length && rest[next].isWhitespace()) || character == '\n'
            if (isBoundary) {
                val raw = rest.substring(chunkStart, next)
                val insideCodeFence = raw.split("```").size % 2 == 0
                val cleaned = SpeechText.clean(raw)
                if (!insideCodeFence && cleaned.length >= MINIMUM_CHUNK_LENGTH) {
                    chunks.add(cleaned)
                    chunkStart = next
                }
            }
            index = next
        }
        consumed += rest.substring(0, chunkStart)

        if (isFinal) {
            val tail = SpeechText.clean(rest.substring(chunkStart))
            if (tail.isNotEmpty()) chunks.add(tail)
            consumed = cumulative
        }
        return chunks
    }

    companion object {
        /** Sentences shorter than this are merged into the next one, so "Yes." is not a lone utterance. */
        const val MINIMUM_CHUNK_LENGTH = 24
    }
}

/** Strips markdown so a reply reads naturally aloud. Twin of SpeechText in the iOS ReplySpeechChunker.swift. */
object SpeechText {
    private val rules: List<Pair<Regex, String>> = listOf(
        "```[\\s\\S]*?```" to " Code on screen. ",
        "!\\[[^\\]]*\\]\\([^)]*\\)" to "",
        "\\[([^\\]]+)\\]\\([^)]*\\)" to "$1",
        "https?://\\S+" to "link",
        "`([^`]*)`" to "$1",
        "(?m)^\\s{0,3}#{1,6}\\s+" to "",
        "(?m)^\\s*[-*+]\\s+" to "",
        "(?m)^\\s*\\d+\\.\\s+" to "",
        "[*_]{1,3}" to "",
        "\\|" to " ",
    ).map { (pattern, template) -> Regex(pattern) to template }

    fun clean(markdown: String): String {
        var text = markdown
        for ((expression, template) in rules) {
            text = expression.replace(text, template)
        }
        return text.split(Regex("\\s+")).filter { it.isNotEmpty() }.joinToString(" ")
    }
}
