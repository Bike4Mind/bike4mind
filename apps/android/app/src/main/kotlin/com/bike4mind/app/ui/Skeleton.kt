package com.bike4mind.app.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyListScope
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.ColorScheme
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp

/** A static placeholder shaped like a two-line list row, shown while the first page loads. */
@Composable
internal fun SkeletonRow(modifier: Modifier = Modifier) {
    Column(modifier = modifier.fillMaxWidth()) {
        Column(
            modifier = Modifier.fillMaxWidth().padding(horizontal = Spacing.m, vertical = Spacing.m),
            verticalArrangement = Arrangement.spacedBy(Spacing.s),
        ) {
            SkeletonBar(widthFraction = 0.6f, height = 16)
            SkeletonBar(widthFraction = 0.35f, height = 12)
        }
        HorizontalDivider()
    }
}

/** Not surfaceVariant: that is the brand panel, identical to the light background. */
internal fun skeletonFill(scheme: ColorScheme): Color = scheme.outline

@Composable
private fun SkeletonBar(widthFraction: Float, height: Int) {
    Box(
        modifier = Modifier
            .fillMaxWidth(widthFraction)
            .height(height.dp)
            .background(skeletonFill(MaterialTheme.colorScheme), RoundedCornerShape(4.dp)),
    )
}

/**
 * [count] skeleton rows; the first carries [loadingLabel] for screen readers and the rest are hidden from them.
 * Static on purpose: an infinite shimmer keeps the compose clock busy, which hangs waitForIdle in Robolectric tests.
 */
internal fun LazyListScope.skeletonRows(loadingLabel: String, tag: String, count: Int = 8) {
    items(count, key = { "skeleton-$it" }) { index ->
        SkeletonRow(
            modifier = if (index == 0) {
                Modifier.testTag(tag).semantics(mergeDescendants = true) { contentDescription = loadingLabel }
            } else {
                Modifier.clearAndSetSemantics {}
            },
        )
    }
}
