package com.bike4mind.app.ui

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.material3.DividerDefaults
import androidx.compose.material3.VerticalDivider
import androidx.compose.foundation.layout.wrapContentWidth
import androidx.compose.runtime.Composable
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.key
import androidx.compose.runtime.saveable.SaveableStateHolder
import androidx.compose.runtime.saveable.rememberSaveableStateHolder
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

/**
 * The chats list beside the open chat (or a placeholder when [detail] is null) when [twoPane], else whichever of the
 * two is shown. Both panes keep one place in the tree in every mode, so a width change keeps the chat's saved state
 * (composer text, scroll); the list's survives only while it stays shown, as on a phone.
 */
@Composable
internal fun ListDetailLayout(twoPane: Boolean, list: @Composable () -> Unit, detail: (@Composable () -> Unit)?, modifier: Modifier = Modifier) {
    val showList = twoPane || detail == null
    Row(modifier = modifier.fillMaxSize()) {
        val listWidth = when {
            twoPane -> Modifier.width(LIST_PANE_WIDTH)
            showList -> Modifier.weight(1f)
            else -> Modifier.width(0.dp)
        }
        Box(modifier = listWidth.fillMaxHeight().testTag("adaptive-list-pane")) {
            if (showList) list()
        }
        VerticalDivider(thickness = if (twoPane) DividerDefaults.Thickness else 0.dp)
        Box(modifier = (if (twoPane || detail != null) Modifier.weight(1f) else Modifier.width(0.dp)).fillMaxHeight().testTag("adaptive-detail-pane")) {
            if (detail != null) {
                detail()
            } else if (twoPane) {
                Notice(title = stringResource(R.string.chat_pane_empty), body = null, tag = "adaptive-detail-placeholder")
            }
        }
    }
}

/**
 * Keeps the list-detail panes' saved UI state (composer text, scroll, search) while another screen covers them, so an
 * overlay returns to the chat as it was; [forget] drops it. A new [owner] starts fresh state; it joins the saved-state
 * key, so it needs a hash that survives process death (a server URL, not an object identity).
 */
@Composable
internal fun rememberPaneState(owner: Any, forget: Boolean): SaveableStateHolder {
    val holder = key(owner) { rememberSaveableStateHolder() }
    SideEffect { if (forget) holder.removeState(PANES_STATE) }
    return holder
}

@Composable
internal fun SaveableStateHolder.Panes(content: @Composable () -> Unit) = SaveableStateProvider(PANES_STATE, content)

private const val PANES_STATE = "panes"

/**
 * The panes AppRoot shows, whose view model stores [ScreenStores.retainOnly] keeps; null while a screen that leaves
 * every pane's view models alone (upgrade, restore still pending) is up. An overlay (settings, brief, artifacts,
 * studio) keeps an open chat's store so the chat comes back as it was; an account screen (signed out, deletion
 * pending) keeps nothing but its own. Must match AppRoot's `when`.
 */
internal fun liveSlots(holding: Boolean, accountScreenUp: Boolean, overlayUp: Boolean, twoPane: Boolean, chatOpen: Boolean): Set<PaneSlot>? = when {
    holding -> null
    accountScreenUp -> setOf(PaneSlot.Primary)
    chatOpen && (twoPane || overlayUp) -> setOf(PaneSlot.Primary, PaneSlot.Detail)
    chatOpen -> setOf(PaneSlot.Detail)
    else -> setOf(PaneSlot.Primary)
}
