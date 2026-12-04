package com.bike4mind.app.ui

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.material3.VerticalDivider
import androidx.compose.foundation.layout.wrapContentWidth
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import com.bike4mind.app.R

/** Material 3 window width classes, measured from the window AppRoot draws into rather than the screen. */
enum class WidthClass { Compact, Medium, Expanded }

internal fun widthClassOf(width: Dp): WidthClass = when {
    width < 600.dp -> WidthClass.Compact
    width < 840.dp -> WidthClass.Medium
    else -> WidthClass.Expanded
}

internal val LocalWidthClass = staticCompositionLocalOf { WidthClass.Compact }

/** Measures the space it is given, so split-screen and freeform windows get the class of their own width. */
@Composable
internal fun ProvideWidthClass(content: @Composable () -> Unit) {
    BoxWithConstraints(propagateMinConstraints = true) {
        CompositionLocalProvider(LocalWidthClass provides widthClassOf(maxWidth), content = content)
    }
}

/** Widest a column of text or controls is allowed to grow before it reads as stretched. */
internal val CONTENT_MAX_WIDTH = 600.dp

/** Takes the full width up to [CONTENT_MAX_WIDTH] and centres itself beyond that; a phone is unchanged. */
internal fun Modifier.readableWidth(): Modifier =
    fillMaxWidth().wrapContentWidth(Alignment.CenterHorizontally).widthIn(max = CONTENT_MAX_WIDTH).fillMaxWidth()

/** Width of the list pane when a list and its detail sit side by side. */
internal val LIST_PANE_WIDTH = 360.dp

/** The chats list beside the open chat, or beside a placeholder when [detail] is null. */
@Composable
internal fun ListDetailLayout(list: @Composable () -> Unit, detail: (@Composable () -> Unit)?, modifier: Modifier = Modifier) {
    Row(modifier = modifier.fillMaxSize()) {
        Box(modifier = Modifier.width(LIST_PANE_WIDTH).fillMaxHeight().testTag("adaptive-list-pane")) { list() }
        VerticalDivider()
        Box(modifier = Modifier.weight(1f).fillMaxHeight().testTag("adaptive-detail-pane")) {
            if (detail != null) {
                detail()
            } else {
                Notice(title = stringResource(R.string.chat_pane_empty), body = null, tag = "adaptive-detail-placeholder")
            }
        }
    }
}

/**
 * The panes AppRoot shows, whose view model stores [ScreenStores.retainOnly] keeps; null while a screen that leaves
 * every pane's view models alone (upgrade, restore still pending) is up. Must match AppRoot's `when`.
 */
internal fun liveSlots(holding: Boolean, otherScreenUp: Boolean, twoPane: Boolean, chatOpen: Boolean): Set<PaneSlot>? = when {
    holding -> null
    otherScreenUp -> setOf(PaneSlot.Primary)
    twoPane && chatOpen -> setOf(PaneSlot.Primary, PaneSlot.Detail)
    chatOpen -> setOf(PaneSlot.Detail)
    else -> setOf(PaneSlot.Primary)
}
