package com.bike4mind.kit.voice

/**
 * Separates the user's words from the speaker's own reply picked up by the mic.
 * Twin of apps/ios B4MKit/Voice/SpeechEchoFilter.swift.
 *
 * The recognizer keeps running while the reply plays, so its transcript can open with the reply itself,
 * misheard here and there, and starting wherever in the reply the recognition task began.
 *
 * Contract: the echo is the longest run from the transcript's start that lines up in order with the reply, after at
 * most `gapTolerance - 1` stray words. Inside it the recognizer may drop reply words, and a run of misheard words
 * (one may be two merged reply words) stands for about as many reply words; the echo resumes after such a run only on
 * two adjacent reply words near where it would have continued, or on the reply's last word when that ends the
 * transcript after at most two misheard words. It needs two matched words, or one lone reply word, and when the
 * user's words follow it, it must reach the chunk now playing. When unsure, words are kept as the user's.
 * Accepted tradeoffs, since no word matcher can tell them apart: user words that continue the reply in place are
 * stripped as echo, and misheard words at the transcript's start or end, or before a last reply word the user
 * talks past, are kept as the user's.
 */
internal object SpeechEchoFilter {
    /** How far ahead in the spoken text the next heard word may land, so dropped words do not break the echo. */
    const val LOOKAHEAD = 8

    /**
     * The part of [recognized] left after its leading echo of [spoken], in the recognizer's own casing.
     * Fewer than [gapTolerance] stray words may come before the echo, and misheard words inside it are skipped.
     */
    fun residual(recognized: String, spoken: List<String>, gapTolerance: Int): String {
        val words = splitWords(recognized)
        val heard = words.map { normalize(it) }
        val chunks = spoken.map { chunk -> splitWords(chunk).map { normalize(it) }.filter { it.isNotEmpty() } }
        val said = chunks.flatten()
        if (heard.none { it.isNotEmpty() } || said.isEmpty()) return recognized
        // Echo the user talks over is what was playing when they began, so it must reach the chunk now playing.
        val recentFrom = maxOf(0, said.size - (chunks.lastOrNull { it.isNotEmpty() }?.size ?: 0) - gapTolerance)

        // A stray or misheard word can come before the echo, so it may begin at any of the first few heard words,
        // and the task may have started anywhere in the reply, so try every place that word was spoken.
        var echoEnd = 0
        for (first in heard.indices.filter { heard[it].isNotEmpty() }.take(maxOf(1, gapTolerance))) {
            for (start in said.indices) {
                if (said[start] != heard[first]) continue
                echoEnd = maxOf(echoEnd, echoLength(heard, said, start, first, recentFrom))
            }
        }
        return words.drop(echoEnd).joinToString(" ")
    }

    /** How many heard words, from the start, are echo when `heard[first]` lines up with `said[start]`. */
    private fun echoLength(heard: List<String>, said: List<String>, start: Int, first: Int, recentFrom: Int): Int {
        var next = start
        var end = 0
        var matched = 0
        var gap = 0
        val order = (first until heard.size).filter { heard[it].isNotEmpty() }
        var position = 0
        while (position < order.size) {
            val index = order[position]
            val word = heard[index]
            position += 1
            if (gap > 0) {
                // One loose match would eat the user's own words ("what is the capital"), so a resume needs the next
                // heard word to follow it in the reply. A lone last reply word is weaker, so it only ends the transcript.
                if (gap >= LOOKAHEAD) break
                val following = if (position < order.size) heard[order[position]] else null
                val candidates = next + gap - 1..next + gap + (if (gap == 1) 1 else 0)
                val resume = candidates.firstOrNull { it + 1 < said.size && said[it] == word && said[it + 1] == following }
                val lastWord =
                    following == null && gap <= 2 && said.last() == word && said.size - 1 in next until next + LOOKAHEAD
                if (lastWord) {
                    next = said.size
                    end = index + 1
                    matched += 1
                    gap = 0
                } else if (resume != null) {
                    next = resume + 2
                    end = order[position] + 1
                    matched += 2
                    gap = 0
                    position += 1
                } else {
                    gap += 1
                }
                continue
            }
            // After a stray word the first two echoed words must be adjacent, or scattered reply words in the
            // user's own question ("what is the capital of ...") would line up as echo.
            val reach = if (matched == 0 || (first > 0 && matched < 2)) 1 else LOOKAHEAD
            val windowStart = minOf(next, said.size)
            val windowEnd = minOf(next + reach, said.size)
            val offset = said.subList(windowStart, windowEnd).indexOf(word)
            if (offset >= 0) {
                next = windowStart + offset + 1
                end = index + 1
                matched += 1
                gap = 0
            } else {
                gap += 1
            }
        }
        // One matching word is more likely the user ("the weather today", "wait Paris"), unless it opens the transcript
        // and is the last word played so far, which is all of the echo a recognizer that started late can catch.
        if (matched < 2 && (first > 0 || (end < heard.size && next < said.size))) return 0
        if (end < heard.size && next < recentFrom) return 0
        return end
    }

    private fun splitWords(text: String): List<String> = text.split(Regex("\\s+")).filter { it.isNotEmpty() }

    private fun normalize(word: String): String {
        val kept = StringBuilder()
        word.lowercase().codePoints().forEach { if (Character.isLetterOrDigit(it)) kept.appendCodePoint(it) }
        return kept.toString()
    }
}
