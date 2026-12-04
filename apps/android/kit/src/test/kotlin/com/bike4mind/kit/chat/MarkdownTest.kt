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
        ).forEach { assertNull(MarkdownInline.webPage(it), it) }
    }
}
