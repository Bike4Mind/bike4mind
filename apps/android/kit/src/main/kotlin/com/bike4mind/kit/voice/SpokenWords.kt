package com.bike4mind.kit.voice

/**
 * Words the way speech is compared: lowercased, apostrophes dropped, punctuation read as a break.
 * Twin of apps/ios B4MKit/Voice/SpokenWords.swift.
 */
internal object SpokenWords {
    fun normalized(text: String): List<String> {
        val kept = StringBuilder()
        text.lowercase().codePoints().forEach { cp ->
            when {
                cp == '\''.code || cp == '\u2019'.code -> Unit
                Character.isLetterOrDigit(cp) -> kept.appendCodePoint(cp)
                else -> kept.append(' ')
            }
        }
        return kept.split(' ').filter { it.isNotEmpty() }
    }

    /** Whether [words] appear back to back, in order, somewhere in [spoken]. */
    fun isRun(words: List<String>, spoken: List<String>): Boolean {
        if (words.isEmpty() || words.size > spoken.size) return false
        return (0..spoken.size - words.size).any { spoken.subList(it, it + words.size) == words }
    }
}
