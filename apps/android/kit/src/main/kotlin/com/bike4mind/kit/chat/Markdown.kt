package com.bike4mind.kit.chat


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
    /** Spans nested deeper than this render as literal text, bounding the recursion here and in any renderer. */
    internal const val MAX_NESTING = 16

    fun parse(text: String): List<InlineSpan> = Parser(text).parse(0, text.length, 0)

    /** [parse] plus the number of parser steps it took, for the linear-time test. */
    internal fun parseCountingSteps(text: String): Pair<List<InlineSpan>, Long> {
        val parser = Parser(text)
        return parser.parse(0, text.length, 0) to parser.steps
    }

    /**
     * The link target to open, or null when the link must not open at all. Model output is steerable by whatever
     * content the model read and link text hides the target, so only http/https pages with a host open; every other
     * scheme (javascript:, intent:, file:, mailto:, ...) renders as its label only. Twin of iOS TranscriptLinkPolicy.
     * The authority is read by hand: java.net.URI reports no host for underscores or non-ASCII names and rejects
     * characters such as `|` that browsers accept.
     */
    fun webPage(url: String): String? {
        val target = url.trim()
        if (target.any { it.isWhitespace() || it.isISOControl() }) return null
        val colon = target.indexOf(':')
        if (colon <= 0) return null
        val scheme = target.substring(0, colon).lowercase()
        if (scheme != "http" && scheme != "https") return null
        if (!target.startsWith("//", colon + 1)) return null
        val authorityStart = colon + 3
        val authorityEnd = target.indexOfAny(charArrayOf('/', '?', '#'), authorityStart).let { if (it < 0) target.length else it }
        val authority = target.substring(authorityStart, authorityEnd)
        if ('\\' in authority) return null
        val hostAndPort = authority.substringAfterLast('@')
        val host = if (hostAndPort.startsWith("[")) {
            hostAndPort.substringBefore(']', missingDelimiterValue = "").removePrefix("[").also {
                val rest = hostAndPort.substringAfter(']', missingDelimiterValue = "")
                if (rest.isNotEmpty() && !rest.matches(PORT)) return null
            }
        } else {
            val portAt = hostAndPort.lastIndexOf(':')
            if (portAt >= 0 && !hostAndPort.substring(portAt).matches(PORT)) return null
            if (portAt >= 0) hostAndPort.substring(0, portAt) else hostAndPort
        }
        return if (host.isEmpty()) null else scheme + target.substring(colon)
    }

    private class LinkMatch(val labelEnd: Int, val url: String, val next: Int)

    /**
     * Linear in the text. Escapes, code spans and bracket and paren pairs are resolved in one pass up front; within each
     * nesting level a next-closer table per delimiter answers every emphasis opener in O(1), so an unclosed `*`, `[`
     * or `[x](` never rescans the rest of the text. Nesting stops at [MAX_NESTING] levels.
     */
    private class Parser(private val s: String) {
        var steps = 0L
        private val n = s.length

        /** Exclusive end of the escape pair or code span starting at an index, else 0. */
        private val atomEnd = IntArray(n)
        private val bracketClose = IntArray(n) { -1 }
        private val parenClose = IntArray(n) { -1 }

        init {
            // Starts of every maximal backtick run, by length, ascending; a code span closes on the next run of its length.
            val runsByLength = HashMap<Int, MutableList<Int>>()
            var k = 0
            while (k < n) {
                steps++
                if (s[k] == '`') {
                    val run = runLength(k, n, '`')
                    runsByLength.getOrPut(run) { mutableListOf() }.add(k)
                    k += run
                } else {
                    k++
                }
            }
            val cursors = HashMap<Int, Int>()
            val brackets = ArrayList<Int>()
            val parens = ArrayList<Int>()
            var i = 0
            while (i < n) {
                steps++
                when (s[i]) {
                    '\\' -> if (i + 1 < n && s[i + 1] in ESCAPABLE) {
                        atomEnd[i] = i + 2
                        i += 2
                    } else {
                        i++
                    }
                    '`' -> {
                        val run = runLength(i, n, '`')
                        val close = runsByLength[run]?.let { nextRun(it, cursors, run, i + run) } ?: -1
                        if (close >= 0) atomEnd[i] = close + run
                        i = if (close >= 0) close + run else i + run
                    }
                    '[' -> {
                        brackets += i
                        i++
                    }
                    ']' -> {
                        if (brackets.isNotEmpty()) bracketClose[brackets.removeAt(brackets.lastIndex)] = i
                        i++
                    }
                    '(' -> {
                        parens += i
                        i++
                    }
                    ')' -> {
                        if (parens.isNotEmpty()) parenClose[parens.removeAt(parens.lastIndex)] = i
                        i++
                    }
                    else -> i++
                }
            }
        }

        /** The first start in [starts] at or after [from]. Queries per length only move forward, so the cursor never rewinds. */
        private fun nextRun(starts: List<Int>, cursors: HashMap<Int, Int>, length: Int, from: Int): Int {
            var at = cursors[length] ?: 0
            while (at < starts.size && starts[at] < from) {
                steps++
                at++
            }
            cursors[length] = at
            return if (at < starts.size) starts[at] else -1
        }

        fun parse(start: Int, end: Int, depth: Int): List<InlineSpan> {
            if (depth > MAX_NESTING) return listOf(InlineSpan.Text(s.substring(start, end)))
            val runs = delimiterRuns(start, end)
            val closers = arrayOfNulls<IntArray>(4)
            val spans = mutableListOf<InlineSpan>()
            val buf = StringBuilder()
            fun flush() {
                if (buf.isNotEmpty()) spans += InlineSpan.Text(buf.toString())
                buf.clear()
            }
            var i = start
            var nextRunIndex = 0
            var run = -1
            while (i < end) {
                steps++
                val c = s[i]
                val atom = atomEnd[i]
                when {
                    atom > 0 && c == '\\' -> {
                        buf.append(s[i + 1])
                        i = atom
                    }
                    atom > 0 -> {
                        flush()
                        val fence = runLength(i, atom, '`')
                        val body = s.substring(i + fence, atom - fence)
                        val padded = body.length >= 2 && body.startsWith(' ') && body.endsWith(' ') && body.isNotBlank()
                        spans += InlineSpan.Code(if (padded) body.substring(1, body.length - 1) else body)
                        i = atom
                    }
                    c == '`' -> {
                        val tick = runLength(i, end, '`')
                        buf.append(s, i, i + tick)
                        i += tick
                    }
                    c == '[' -> {
                        val link = link(i, end)
                        if (link == null) {
                            buf.append(c)
                            i++
                        } else {
                            flush()
                            spans += InlineSpan.Link(parse(i + 1, link.labelEnd, depth + 1), link.url)
                            i = link.next
                        }
                    }
                    c == '*' || c == '_' -> {
                        if (nextRunIndex < runs.count && runs.start(nextRunIndex) == i) run = nextRunIndex++
                        val width = if (runs.end(run) - i >= 2) 2 else 1
                        val closer = if (opens(i, width, end, c)) {
                            val key = (if (c == '*') 0 else 2) + width - 1
                            val table = closers[key] ?: closerTable(runs, end, c, width).also { closers[key] = it }
                            table[run + 1]
                        } else {
                            -1
                        }
                        if (closer < 0) {
                            buf.append(s, i, i + width)
                            i += width
                        } else {
                            flush()
                            val after = runs.end(closer)
                            var inner = parse(i + width, after - width, depth + 1)
                            // A triple closer's extra delimiters belong outside when nothing inside consumed them:
                            // `*a***` is italic `a` then a literal `**`, as in CommonMark.
                            val extra = s.substring(runs.start(closer), after - width)
                            val last = inner.lastOrNull()
                            val unused = extra.isNotEmpty() && last is InlineSpan.Text && last.text.endsWith(extra)
                            if (unused) {
                                val kept = (last as InlineSpan.Text).text.dropLast(extra.length)
                                inner = inner.dropLast(1) + listOfNotNull(kept.takeIf { it.isNotEmpty() }?.let(InlineSpan::Text))
                            }
                            spans += if (width == 2) InlineSpan.Bold(inner) else InlineSpan.Italic(inner)
                            if (unused) buf.append(extra)
                            i = after
                            nextRunIndex = closer + 1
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

        /**
         * Starts of the `*` and `_` runs this level's loop in [parse] reaches, walking exactly as it does: escapes, code
         * spans and links are skipped whole, so a delimiter inside a link target never closes emphasis outside it.
         */
        private fun delimiterRuns(start: Int, end: Int): Runs {
            val bounds = ArrayList<Int>()
            var i = start
            while (i < end) {
                steps++
                val c = s[i]
                i = when {
                    atomEnd[i] > 0 -> atomEnd[i]
                    c == '`' -> i + runLength(i, end, '`')
                    c == '[' -> link(i, end)?.next ?: (i + 1)
                    c == '*' || c == '_' -> {
                        val after = i + runLength(i, end, c)
                        bounds += i
                        bounds += after
                        after
                    }
                    else -> i + 1
                }
            }
            return Runs(bounds.toIntArray())
        }

        /** Delimiter runs as start/end pairs, ends exclusive and bounded by the level's end. */
        private class Runs(private val bounds: IntArray) {
            val count get() = bounds.size / 2
            fun start(index: Int) = bounds[2 * index]
            fun end(index: Int) = bounds[2 * index + 1]
        }

        /**
         * For each run index, the first run at or after it that closes a [c] opener of [width], or -1. A closer is a run of
         * exactly [width] (or three, closing both levels as in `***both***`) not preceded by whitespace; a `_` closer must
         * not be followed by a letter or digit, so snake_case stays literal.
         */
        private fun closerTable(runs: Runs, end: Int, c: Char, width: Int): IntArray {
            val table = IntArray(runs.count + 1)
            table[runs.count] = -1
            for (r in runs.count - 1 downTo 0) {
                steps++
                val at = runs.start(r)
                val after = runs.end(r)
                val length = after - at
                val closes = s[at] == c && (length == width || length == 3) && at > 0 && !s[at - 1].isWhitespace() &&
                    (c != '_' || after >= end || !s[after].isLetterOrDigit())
                table[r] = if (closes) r else table[r + 1]
            }
            return table
        }

        /** An opener must not be followed by whitespace, and `_` must not sit inside a word. */
        private fun opens(open: Int, width: Int, end: Int, c: Char): Boolean {
            val first = open + width
            if (first >= end || s[first].isWhitespace()) return false
            return c != '_' || open == 0 || !s[open - 1].isLetterOrDigit()
        }

        /** `[label](url)` or `[label](url "title")`; brackets in the label and parens in the target stay balanced. */
        private fun link(open: Int, end: Int): LinkMatch? {
            val labelEnd = bracketClose[open]
            if (labelEnd < 0 || labelEnd + 1 >= end || s[labelEnd + 1] != '(') return null
            // Balanced parentheses stay in the target, as in https://en.wikipedia.org/wiki/Bike_(disambiguation).
            val close = parenClose[labelEnd + 1]
            if (close < 0 || close >= end) return null
            var from = labelEnd + 2
            while (from < close && s[from].isWhitespace()) {
                steps++
                from++
            }
            var to = from
            while (to < close && !s[to].isWhitespace()) {
                steps++
                to++
            }
            val target = s.substring(from, to).removeSurrounding("<", ">")
            return if (target.isEmpty()) null else LinkMatch(labelEnd, target, close + 1)
        }

        private fun runLength(from: Int, end: Int, c: Char): Int {
            var length = 0
            while (from + length < end && s[from + length] == c) {
                steps++
                length++
            }
            return length
        }
    }

    private val PORT = Regex(":[0-9]*")
    private const val ESCAPABLE = "\\`*_{}[]()#+-.!>~|"
}
