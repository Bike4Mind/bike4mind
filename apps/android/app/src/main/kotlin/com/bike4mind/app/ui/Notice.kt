package com.bike4mind.app.ui

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.LocalTextStyle
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp

/**
 * A full-screen message (loading failed, nothing here yet) with an optional single action. Its title is a live region
 * ([LiveRegionMode.Assertive] for a failure), so a title change is announced; a Notice that is newly composed may not
 * be announced, so a message that must be heard on arrival belongs in a [LiveRegionText] that is already on screen.
 */
@Composable
internal fun Notice(
    title: String,
    body: String?,
    tag: String,
    action: Pair<String, () -> Unit>? = null,
    actionTag: String? = null,
    liveRegion: LiveRegionMode = LiveRegionMode.Polite,
) {
    Centered(tag = tag) {
        Column(
            modifier = Modifier.padding(Spacing.l),
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.spacedBy(Spacing.m),
        ) {
            Text(
                title,
                style = MaterialTheme.typography.titleMedium,
                textAlign = TextAlign.Center,
                modifier = Modifier.semantics { this.liveRegion = liveRegion },
            )
            body?.let {
                Text(it, style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant, textAlign = TextAlign.Center)
            }
            action?.let { (label, onClick) ->
                OutlinedButton(onClick = onClick, modifier = actionTag?.let { Modifier.testTag(it) } ?: Modifier) { Text(label) }
            }
        }
    }
}

/**
 * Status or error text that stays composed, as a 1dp placeholder while [text] is null or empty, so the message arriving is a
 * text change TalkBack announces. Compose sends live-region events only for a node that was already on screen, and
 * drops a zero-size node from the accessibility tree, so a Text composed only once the message exists, or collapsed
 * to nothing while empty, is not announced reliably. [modifier] applies only while there is text.
 */
@Composable
internal fun LiveRegionText(
    text: String?,
    mode: LiveRegionMode,
    modifier: Modifier = Modifier,
    style: TextStyle = LocalTextStyle.current,
    color: Color = Color.Unspecified,
) {
    Text(
        text = text.orEmpty(),
        style = style,
        color = color,
        // The placeholder drops its empty Text semantics, or TalkBack can focus a blank 1dp node.
        modifier = if (text.isNullOrEmpty()) {
            Modifier.fillMaxWidth().height(1.dp).clearAndSetSemantics { liveRegion = mode }
        } else {
            modifier.semantics { liveRegion = mode }
        },
    )
}

@Composable
internal fun Centered(tag: String, content: @Composable () -> Unit) {
    Box(modifier = Modifier.fillMaxSize().testTag(tag), contentAlignment = Alignment.Center) { content() }
}

/**
 * Makes a screen-sized [content] that does not scroll (a [Notice]) scroll by zero, so a PullToRefreshBox around it
 * still sees the pull. [content] gets the full height, so fillMaxSize inside it works as usual.
 */
@Composable
internal fun Pullable(content: @Composable () -> Unit) {
    BoxWithConstraints(modifier = Modifier.fillMaxSize()) {
        val height = maxHeight
        Box(modifier = Modifier.fillMaxWidth().verticalScroll(rememberScrollState()).height(height)) { content() }
    }
}
