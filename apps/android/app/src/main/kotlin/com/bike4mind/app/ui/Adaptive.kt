package com.bike4mind.app.ui

import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.layout.wrapContentWidth
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp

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
