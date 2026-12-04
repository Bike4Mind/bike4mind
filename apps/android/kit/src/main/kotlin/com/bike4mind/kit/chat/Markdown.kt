package com.bike4mind.kit.chat

import java.net.URI
import java.net.URISyntaxException

/**
 * A reply split into block constructs (headings, list items, quotes, rules, fenced code) so each renders as its own
 * view, as the web reply does. Every case's text is still inline Markdown for [MarkdownInline.parse]. Twin of iOS
 * B4MKit Sessions/MarkdownText.swift: keep the two in step.
 */
sealed interface MarkdownBlock {
    data class Prose(val text: String) : MarkdownBlock
    data class Heading(val level: Int, val text: String) : MarkdownBlock
    data class ListItem(val marker: ListMarker, val depth: Int, val text: String) : MarkdownBlock
    data class Quote(val text: String) : MarkdownBlock
    data object Rule : MarkdownBlock
    data class Code(val language: String?, val code: String) : MarkdownBlock

    sealed interface ListMarker {
        data object Bullet : ListMarker

        /** The source's own number and delimiter, e.g. "3." or "3)". */
        data class Number(val label: String) : ListMarker
    }

    companion object {
        /**
         * Splits on ``` and ~~~ fences and on block lines. A fence still open at the end (a reply mid-stream) runs to
         * the end of the text, so streaming code shows as code before its closing fence arrives.
         */
        fun split(source: String): List<MarkdownBlock> {
            val blocks = mutableListOf<MarkdownBlock>()
            val prose = mutableListOf<String>()
            val quote = mutableListOf<String>()
            val code = mutableListOf<String>()
            var fence: String? = null
            var language: String? = null

            fun flushProse() {
                val text = prose.joinToString("\n").trim('\n')
                if (text.isNotBlank()) blocks += Prose(text)
                prose.clear()
            }
            fun flushQuote() {
                if (quote.isNotEmpty()) blocks += Quote(quote.joinToString("\n"))
                quote.clear()
            }

            for (raw in source.split("\n")) {
                val line = raw.removeSuffix("\r")
                val trimmed = line.trim(' ', '\t')
                val open = fence
                if (open != null) {
                    if (closes(open, trimmed)) {
                        blocks += Code(language, code.joinToString("\n"))
                        code.clear()
                        fence = null
                    } else {
                        code += line
                    }
                    continue
                }
                val marker = fenceMarker(trimmed)
                val quoted = quoteText(trimmed)
                val block = if (marker == null && quoted == null) blockLine(line, trimmed) else null
                when {
                    marker != null -> {
                        flushProse()
                        flushQuote()
                        fence = marker
                        language = trimmed.drop(marker.length).trim().split(' ').first().ifEmpty { null }
                    }
                    quoted != null -> {
                        flushProse()
                        quote += quoted
                    }
                    block != null -> {
                        flushProse()
                        flushQuote()
                        blocks += block
                    }
                    else -> {
                        flushQuote()
                        prose += line
                    }
                }
            }
            if (fence != null) blocks += Code(language, code.joinToString("\n"))
            flushProse()
            flushQuote()
            return blocks
        }

        /** Headings and rules allow at most three columns of indent; list items keep their indent as nesting depth. */
        private fun blockLine(line: String, trimmed: String): MarkdownBlock? {
            if (indentWidth(line) < 4) {
                heading(trimmed)?.let { return it }
                if (isRule(trimmed)) return Rule
            }
            return listItem(line)
        }

        /** Leading spaces and tabs in columns, a tab counting as four. */
        private fun indentWidth(line: String): Int =
            line.takeWhile { it == ' ' || it == '\t' }.sumOf { if (it == '\t') 4 else 1 }

        /** ATX heading: 1-6 `#` then a space and text. A closing run of `#` is dropped. */
        private fun heading(line: String): MarkdownBlock? {
            val level = line.takeWhile { it == '#' }.length
            if (level !in 1..6) return null
            val rest = line.drop(level)
            if (!rest.startsWith(' ')) return null
            var text = rest.trim()
            val closing = text.takeLastWhile { it == '#' }.length
            if (closing > 0 && (closing == text.length || text.dropLast(closing).endsWith(' '))) {
                text = text.dropLast(closing).trim()
            }
            return if (text.isEmpty()) null else Heading(level, text)
        }

        /** Three or more `-`, `*` or `_` alone on a line (spaces between allowed). */
        private fun isRule(line: String): Boolean {
            val marks = line.filter { it != ' ' }
            val first = marks.firstOrNull() ?: return false
            return marks.length >= 3 && first in "-*_" && marks.all { it == first }
        }

        /** `- `, `* `, `+ ` or `1. ` / `1) `; every two leading spaces nest one level deeper. */
        private fun listItem(line: String): MarkdownBlock? {
            val depth = indentWidth(line) / 2
            val body = line.trimStart(' ', '\t')
            if (body.length >= 2 && body[0] in "-*+" && body[1] == ' ') {
                val text = body.drop(2).trim()
                return if (text.isEmpty()) null else ListItem(ListMarker.Bullet, depth, text)
            }
            val digits = body.takeWhile { it in '0'..'9' }
            if (digits.length !in 1..9) return null
            val after = body.drop(digits.length)
            if (after.length < 2 || after[0] !in ".)" || after[1] != ' ') return null
            val text = after.drop(2).trim()
            return if (text.isEmpty()) null else ListItem(ListMarker.Number(digits + after[0]), depth, text)
        }

        private fun quoteText(line: String): String? {
            if (!line.startsWith('>')) return null
            return line.drop(1).removePrefix(" ")
        }

        /** A closing fence is a run of the opening character at least as long as the opening run. */
        private fun closes(marker: String, line: String): Boolean =
            line.length >= marker.length && line.all { it == marker[0] }

        /** The opening run of a fence line. A backtick fence's info string cannot contain a backtick. */
        private fun fenceMarker(line: String): String? {
            for (c in charArrayOf('`', '~')) {
                val run = line.takeWhile { it == c }
                if (run.length < 3) continue
                if (c == '`' && line.drop(run.length).contains('`')) return null
                return run
            }
            return null
        }
    }
}

/** An inline run of a Markdown block. Unclosed emphasis or code markers stay literal text. */
sealed interface InlineSpan {
    data class Text(val text: String) : InlineSpan
    data class Bold(val children: List<InlineSpan>) : InlineSpan
    data class Italic(val children: List<InlineSpan>) : InlineSpan
    data class Code(val text: String) : InlineSpan
    data class Link(val label: List<InlineSpan>, val url: String) : InlineSpan
}

object MarkdownInline {
    fun parse(text: String): List<InlineSpan> = parse(text, 0, text.length)

    /**
     * The link target to open, or null when the link must not open at all. Model output is steerable by whatever
     * content the model read and link text hides the target, so only http/https pages with a host open; every other
     * scheme (javascript:, intent:, file:, mailto:, ...) renders as its label only. Twin of iOS TranscriptLinkPolicy.
     */
    fun webPage(url: String): String? {
        val uri = try {
            URI(url.trim())
        } catch (malformed: URISyntaxException) {
            return null
        }
        val scheme = uri.scheme?.lowercase() ?: return null
        if (scheme != "http" && scheme != "https") return null
        return if (uri.host.isNullOrEmpty()) null else uri.toString()
    }

    private fun parse(s: String, start: Int, end: Int): List<InlineSpan> {
        val spans = mutableListOf<InlineSpan>()
        val buf = StringBuilder()
        fun flush() {
            if (buf.isNotEmpty()) spans += InlineSpan.Text(buf.toString())
            buf.clear()
        }
        var i = start
        while (i < end) {
            val c = s[i]
            when {
                c == '\\' && i + 1 < end && s[i + 1] in ESCAPABLE -> {
                    buf.append(s[i + 1])
                    i += 2
                }
                c == '`' -> {
                    val run = s.runLength(i, end, '`')
                    val close = findRun(s, i + run, end, '`', run)
                    if (close < 0) {
                        buf.append(s, i, i + run)
                        i += run
                    } else {
                        flush()
                        val body = s.substring(i + run, close)
                        val padded = body.length >= 2 && body.startsWith(' ') && body.endsWith(' ') && body.isNotBlank()
                        spans += InlineSpan.Code(if (padded) body.substring(1, body.length - 1) else body)
                        i = close + run
                    }
                }
                c == '[' -> {
                    val link = link(s, i, end)
                    if (link == null) {
                        buf.append(c)
                        i++
                    } else {
                        flush()
                        spans += InlineSpan.Link(parse(s, i + 1, link.labelEnd), link.url)
                        i = link.next
                    }
                }
                c == '*' || c == '_' -> {
                    val width = if (i + 1 < end && s[i + 1] == c) 2 else 1
                    val close = emphasisClose(s, i, end, c, width)
                    if (close < 0) {
                        buf.append(s, i, i + width)
                        i += width
                    } else {
                        flush()
                        val inner = parse(s, i + width, close)
                        spans += if (width == 2) InlineSpan.Bold(inner) else InlineSpan.Italic(inner)
                        i = close + width
                    }
                }
                else -> {
                    buf.append(c)
                    i++
                }
            }
        }
        flush()
        return spans
    }

    private class LinkMatch(val labelEnd: Int, val url: String, val next: Int)

    /** `[label](url)` or `[label](url "title")`; nested brackets in the label are balanced. */
    private fun link(s: String, open: Int, end: Int): LinkMatch? {
        var depth = 0
        var i = open
        var labelEnd = -1
        while (i < end) {
            when (s[i]) {
                '\\' -> i++
                '[' -> depth++
                ']' -> if (--depth == 0) {
                    labelEnd = i
                    break
                }
            }
            i++
        }
        if (labelEnd < 0 || labelEnd + 1 >= end || s[labelEnd + 1] != '(') return null
        // Balanced parentheses stay in the target, as in https://en.wikipedia.org/wiki/Bike_(disambiguation).
        var parens = 0
        var close = -1
        for (j in labelEnd + 2 until end) {
            if (s[j] == '(') parens++
            if (s[j] == ')' && parens-- == 0) {
                close = j
                break
            }
        }
        if (close < 0) return null
        val target = s.substring(labelEnd + 2, close).trim().split(' ', '\t').first().removeSurrounding("<", ">")
        if (target.isEmpty()) return null
        return LinkMatch(labelEnd, target, close + 1)
    }

    /**
     * The index of the closing delimiter, or -1. The opener must not be followed by whitespace and the closer must not
     * follow it; `_` must not sit inside a word on either side, so snake_case stays literal.
     */
    private fun emphasisClose(s: String, open: Int, end: Int, c: Char, width: Int): Int {
        val first = open + width
        if (first >= end || s[first].isWhitespace()) return -1
        if (c == '_' && open > 0 && s[open - 1].isLetterOrDigit()) return -1
        var j = first + 1
        while (j <= end - width) {
            when {
                s[j] == '\\' -> j += 2
                s[j] == '`' -> {
                    val run = s.runLength(j, end, '`')
                    val skip = findRun(s, j + run, end, '`', run)
                    j = if (skip < 0) j + run else skip + run
                }
                s[j] == c -> {
                    val run = s.runLength(j, end, c)
                    // A run of three closes both levels, as in ***both***: the outer delimiter takes its tail.
                    val fits = run == width || run == 3
                    val closesHere = fits && !s[j - 1].isWhitespace() &&
                        (c != '_' || j + run >= end || !s[j + run].isLetterOrDigit())
                    if (closesHere) return j + run - width
                    j += run
                }
                else -> j++
            }
        }
        return -1
    }

    private fun String.runLength(from: Int, end: Int, c: Char): Int {
        var n = 0
        while (from + n < end && this[from + n] == c) n++
        return n
    }

    /** The start of the next run of exactly [length] [c] characters at or after [from], or -1. */
    private fun findRun(s: String, from: Int, end: Int, c: Char, length: Int): Int {
        var j = from
        while (j < end) {
            if (s[j] == c) {
                val run = s.runLength(j, end, c)
                if (run == length) return j
                j += run
            } else {
                j++
            }
        }
        return -1
    }

    private const val ESCAPABLE = "\\`*_{}[]()#+-.!>~|"
}
