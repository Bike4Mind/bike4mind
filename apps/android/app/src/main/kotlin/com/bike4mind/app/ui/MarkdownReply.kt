package com.bike4mind.app.ui

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.IntrinsicSize
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.LinkAnnotation
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.TextLinkStyles
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.text.withLink
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.dp
import com.bike4mind.kit.chat.InlineSpan
import com.bike4mind.kit.chat.MarkdownBlock
import com.bike4mind.kit.chat.MarkdownInline

/**
 * An assistant reply rendered from its Markdown: headings, lists, quotes, rules and fenced code as their own views,
 * inline emphasis, code and links within each. Links open only through [onOpenLink], and only when
 * [MarkdownInline.webPage] allows the target; any other link shows as its label.
 */
@Composable
fun MarkdownReply(source: String, modifier: Modifier = Modifier, onOpenLink: ((String) -> Unit)? = null) {
    val context = LocalContext.current
    val open = remember(onOpenLink, context) { onOpenLink ?: { url: String -> openInCustomTab(context, url) } }
    val blocks = remember(source) { MarkdownBlock.split(source) }
    val dark = isSystemInDarkTheme()
    val colors = BrandTokens.Colors
    val ink = colors.readingInk.pick(dark)
    val accent = colors.accent.pick(dark)
    val codeFill = colors.codeSurface.pick(dark)
    val body = MaterialTheme.typography.bodyLarge.copy(color = ink)
    // Parsed once per reply text and theme rather than on every recomposition.
    val inlines = remember(blocks, accent, codeFill, open) {
        blocks.map { block ->
            val text = when (block) {
                is MarkdownBlock.Prose -> block.text
                is MarkdownBlock.Heading -> block.text
                is MarkdownBlock.ListItem -> block.text
                is MarkdownBlock.Quote -> block.text
                MarkdownBlock.Rule, is MarkdownBlock.Code -> null
            }
            text?.let { inlineText(MarkdownInline.parse(it), accent, codeFill, open) }
        }
    }
    fun inline(index: Int) = inlines[index] ?: AnnotatedString("")

    Column(modifier = modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(Spacing.s)) {
        for ((index, block) in blocks.withIndex()) {
            when (block) {
                is MarkdownBlock.Prose -> Text(inline(index), style = body)
                is MarkdownBlock.Heading -> Text(
                    inline(index),
                    style = headingStyle(block.level).copy(color = ink, fontWeight = FontWeight.SemiBold),
                    modifier = Modifier.semantics { heading() }.testTag("message-heading"),
                )
                is MarkdownBlock.ListItem -> Row(
                    modifier = Modifier.padding(start = Spacing.m * block.depth).testTag("message-list-item"),
                    horizontalArrangement = Arrangement.spacedBy(Spacing.s),
                ) {
                    val marker = when (val m = block.marker) {
                        MarkdownBlock.ListMarker.Bullet -> "\u2022"
                        is MarkdownBlock.ListMarker.Number -> m.label
                    }
                    Text(marker, style = body)
                    Text(inline(index), style = body)
                }
                is MarkdownBlock.Quote -> Row(modifier = Modifier.height(IntrinsicSize.Min).testTag("message-quote")) {
                    Box(Modifier.width(3.dp).fillMaxHeight().background(colors.divider.pick(dark)))
                    Text(inline(index), style = body.copy(fontStyle = FontStyle.Italic), modifier = Modifier.padding(start = Spacing.m))
                }
                MarkdownBlock.Rule -> HorizontalDivider(color = colors.divider.pick(dark))
                is MarkdownBlock.Code -> Surface(
                    color = codeFill,
                    border = BorderStroke(1.dp, colors.codeFrame.pick(dark)),
                    shape = RoundedCornerShape(BrandTokens.Radius.md),
                    modifier = Modifier.fillMaxWidth().testTag("message-code-block"),
                ) {
                    // Long lines scroll sideways rather than wrap, so code keeps its shape.
                    Text(
                        block.code,
                        style = MaterialTheme.typography.bodyMedium.copy(color = ink, fontFamily = FontFamily.Monospace),
                        softWrap = false,
                        modifier = Modifier.horizontalScroll(rememberScrollState()).padding(Spacing.m),
                    )
                }
            }
        }
    }
}

@Composable
private fun headingStyle(level: Int): TextStyle = when (level) {
    1 -> MaterialTheme.typography.titleLarge
    2 -> MaterialTheme.typography.titleMedium
    else -> MaterialTheme.typography.titleSmall
}

/**
 * Inline spans as styled text. A link the policy allows becomes a [LinkAnnotation.Clickable] calling [onOpenLink];
 * never a LinkAnnotation.Url, which opens through the platform UriHandler and so skips both the scheme check and
 * the browser-package pin in [openInCustomTab].
 */
internal fun inlineText(spans: List<InlineSpan>, accent: Color, codeFill: Color, onOpenLink: (String) -> Unit): AnnotatedString =
    buildAnnotatedString {
        val linkStyles = TextLinkStyles(SpanStyle(color = accent, textDecoration = TextDecoration.Underline))
        fun appendSpans(spans: List<InlineSpan>) {
            for (span in spans) {
                when (span) {
                    is InlineSpan.Text -> append(span.text)
                    is InlineSpan.Bold -> withStyle(SpanStyle(fontWeight = FontWeight.Bold)) { appendSpans(span.children) }
                    is InlineSpan.Italic -> withStyle(SpanStyle(fontStyle = FontStyle.Italic)) { appendSpans(span.children) }
                    is InlineSpan.Code -> withStyle(SpanStyle(fontFamily = FontFamily.Monospace, background = codeFill)) { append(span.text) }
                    is InlineSpan.Link -> {
                        val target = MarkdownInline.webPage(span.url)
                        if (target == null) {
                            appendSpans(span.label)
                        } else {
                            withLink(LinkAnnotation.Clickable(tag = target, styles = linkStyles) { onOpenLink(target) }) { appendSpans(span.label) }
                        }
                    }
                }
            }
        }
        appendSpans(spans)
    }
