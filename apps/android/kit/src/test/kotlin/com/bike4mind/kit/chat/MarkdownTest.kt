package com.bike4mind.kit.chat

import com.bike4mind.kit.chat.InlineSpan.Bold
import com.bike4mind.kit.chat.InlineSpan.Code
import com.bike4mind.kit.chat.InlineSpan.Italic
import com.bike4mind.kit.chat.InlineSpan.Link
import com.bike4mind.kit.chat.InlineSpan.Text
import com.bike4mind.kit.chat.MarkdownBlock.ListMarker
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull
import kotlin.test.assertTrue

class MarkdownTest {
    private fun split(source: String) = MarkdownBlock.split(source)

    @Test
    fun splitsHeadingsListsQuotesRulesAndProse() {
        val blocks = split("# Title ##\nIntro line\nsecond line\n\n- one\n  - nested\n3) three\n> quoted\n> more\n---\nEnd")
        assertEquals(
            listOf(
                MarkdownBlock.Heading(1, "Title"),
                MarkdownBlock.Prose("Intro line\nsecond line"),
                MarkdownBlock.ListItem(ListMarker.Bullet, 0, "one"),
                MarkdownBlock.ListItem(ListMarker.Bullet, 1, "nested"),
                MarkdownBlock.ListItem(ListMarker.Number("3)"), 0, "three"),
                MarkdownBlock.Quote("quoted\nmore"),
                MarkdownBlock.Rule,
                MarkdownBlock.Prose("End"),
            ),
            blocks,
        )
    }

    @Test
    fun fencedCodeKeepsLanguageAndBodyVerbatim() {
        assertEquals(
            listOf(MarkdownBlock.Prose("Run:"), MarkdownBlock.Code("kotlin", "val x = 1\n# not a heading"), MarkdownBlock.Prose("Done")),
            split("Run:\n```kotlin\nval x = 1\n# not a heading\n```\nDone"),
        )
        assertEquals(listOf(MarkdownBlock.Code(null, "a")), split("~~~~\na\n~~~~"))
    }

    @Test
    fun anUnterminatedFenceMidStreamStaysCodeToTheEnd() =
        assertEquals(listOf(MarkdownBlock.Prose("Here:"), MarkdownBlock.Code("py", "print(1)\n")), split("Here:\n```py\nprint(1)\n"))

    @Test
    fun aBacktickFenceWithABacktickInItsInfoIsNotAFence() =
        assertEquals(listOf(MarkdownBlock.Prose("```npm install```")), split("```npm install```"))

    @Test
    fun crlfRepliesSplitLikeLf() =
        assertEquals(listOf(MarkdownBlock.Heading(2, "Hi"), MarkdownBlock.Prose("there")), split("## Hi\r\nthere\r\n"))

    @Test
    fun emptyAndWhitespaceRepliesHaveNoBlocks() {
        assertEquals(emptyList(), split(""))
        assertEquals(emptyList(), split("  \n\n \t"))
    }

    @Test
    fun deepIndentIsNotAHeadingAndHashWithoutSpaceIsProse() =
        assertEquals(listOf(MarkdownBlock.Prose("    # comment\n#tag")), split("    # comment\n#tag"))

    @Test
    fun parsesInlineEmphasisCodeAndLinks() {
        assertEquals(
            listOf(
                Bold(listOf(Text("bold"))),
                Text(" and "),
                Italic(listOf(Text("it"))),
                Text(" "),
                Code("x*y"),
                Text(" "),
                Link(listOf(Text("site")), "https://example.com/a"),
            ),
            MarkdownInline.parse("**bold** and _it_ `x*y` [site](https://example.com/a \"t\")"),
        )
    }

    @Test
    fun linkTargetsKeepBalancedParentheses() {
        assertEquals(
            listOf(Link(listOf(Text("wiki")), "https://en.wikipedia.org/wiki/Bike_(disambiguation)"), Text(".")),
            MarkdownInline.parse("[wiki](https://en.wikipedia.org/wiki/Bike_(disambiguation))."),
        )
        assertEquals(listOf(Link(listOf(Text("x")), "javascript:alert(1)")), MarkdownInline.parse("[x](javascript:alert(1))"))
    }

    @Test
    fun nestedEmphasisAndTripleRuns() {
        assertEquals(listOf(Bold(listOf(Italic(listOf(Text("both")))))), MarkdownInline.parse("***both***"))
        assertEquals(listOf(Italic(listOf(Text("a "), Bold(listOf(Text("b")))))), MarkdownInline.parse("*a **b***"))
        assertEquals(listOf(Bold(listOf(Text("a "), Italic(listOf(Text("b")))))), MarkdownInline.parse("**a *b***"))
    }

    @Test
    fun aTripleCloserLeavesItsUnusedDelimitersLiteral() {
        assertEquals(listOf(Italic(listOf(Text("a"))), Text("**")), MarkdownInline.parse("*a***"))
        assertEquals(listOf(Bold(listOf(Text("a"))), Text("*")), MarkdownInline.parse("**a***"))
        assertEquals(listOf(Italic(listOf(Text("a"))), Text("** b")), MarkdownInline.parse("*a*** b"))
        assertEquals(listOf(Italic(listOf(Text("a*"))), Text("**")), MarkdownInline.parse("*a\\****"))
    }

    @Test
    fun unclosedAndMisplacedMarkersStayLiteral() {
        assertEquals(listOf(Text("**open and `tick")), MarkdownInline.parse("**open and `tick"))
        assertEquals(listOf(Text("snake_case_name and 2 * 3 * 4")), MarkdownInline.parse("snake_case_name and 2 * 3 * 4"))
        assertEquals(listOf(Text("[label] (x) [y](")), MarkdownInline.parse("[label] (x) [y]("))
        assertEquals(listOf(Text("*not italic*")), MarkdownInline.parse("\\*not italic\\*"))
    }

    @Test
    fun webPageAllowsOnlyHttpAndHttpsWithAHost() {
        assertEquals("https://example.com/x?y=1", MarkdownInline.webPage("https://example.com/x?y=1"))
        assertEquals("HTTP://example.com", MarkdownInline.webPage("HTTP://example.com"))
        listOf(
            "javascript:alert(1)",
            "JAVASCRIPT:alert(1)",
            "intent://scan/#Intent;scheme=zxing;end",
            "file:///etc/hosts",
            "mailto:a@example.com",
            "tel:123",
            "https:///no-host",
            "https://",
            "//example.com",
            "/relative",
            "https://exa mple.com",
            "https://user@",
            "https://example.com:8o80/",
            "https://[::1/",
        ).forEach { assertNull(MarkdownInline.webPage(it), it) }
    }

    @Test
    fun webPageAcceptsHostsJavaNetUriRejects() {
        listOf(
            "https://my_host.example.com/a",
            "https://b\u00fccher.example/",
            "https://example.com/a|b",
            "https://user@example.com:8080/x",
            "https://[::1]:8080/",
        ).forEach { assertEquals(it, MarkdownInline.webPage(it), it) }
    }

    @Test
    fun aDelimiterInsideALinkTargetDoesNotCloseEmphasis() =
        assertEquals(
            listOf(Italic(listOf(Text("see "), Link(listOf(Text("x")), "https://a.com/p*q")))),
            MarkdownInline.parse("*see [x](https://a.com/p*q)*"),
        )

    @Test
    fun aCodeSpanBindsTighterThanALink() =
        assertEquals(listOf(Text("[a "), Code("b](https://a.com) c")), MarkdownInline.parse("[a `b](https://a.com) c`"))

    @Test
    fun unclosedOpenersParseInLinearSteps() {
        listOf("*a ", "_a ", "**a ", "[", "[a](", "`a ", "``a`", "[a]", "*[a](", "*[a](b*) ", "_[a](b_) [", "**a *b ").forEach { unit ->
            val small = MarkdownInline.parseCountingSteps(unit.repeat(2_000))
            val large = MarkdownInline.parseCountingSteps(unit.repeat(16_000))
            val length = unit.length * 16_000
            // 8x the input: quadratic parsing takes about 64x the steps, linear about 8x at a few steps a char.
            assertTrue(large.second <= small.second * 10, "'$unit': ${small.second} -> ${large.second} steps")
            assertTrue(large.second <= 30L * length, "'$unit': ${large.second} steps for $length chars")
        }
    }

    @Test
    fun deepNestingIsCappedRatherThanRecursedWithoutBound() {
        fun depth(spans: List<InlineSpan>): Int = spans.maxOfOrNull { span ->
            when (span) {
                is Bold -> 1 + depth(span.children)
                is Italic -> 1 + depth(span.children)
                is Link -> 1 + depth(span.label)
                else -> 0
            }
        } ?: 0
        val spans = MarkdownInline.parse("[".repeat(20_000) + "a" + "](https://a.com)".repeat(20_000))
        assertEquals(MarkdownInline.MAX_NESTING + 1, depth(spans))
        fun deepest(spans: List<InlineSpan>): List<InlineSpan> = spans.firstNotNullOfOrNull { span ->
            when (span) {
                is Link -> deepest(span.label)
                else -> null
            }
        } ?: spans
        assertEquals(
            listOf(Text("[".repeat(20_000 - MarkdownInline.MAX_NESTING - 1) + "a" + "](https://a.com)".repeat(20_000 - MarkdownInline.MAX_NESTING - 1))),
            deepest(spans),
        )
    }
}
