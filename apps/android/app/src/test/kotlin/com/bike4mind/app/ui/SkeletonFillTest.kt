package com.bike4mind.app.ui

import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.luminance
import org.junit.Assert.assertTrue
import org.junit.Test

class SkeletonFillTest {
    private fun contrast(a: Color, b: Color): Float {
        val (hi, lo) = listOf(a.luminance(), b.luminance()).sortedDescending()
        return (hi + 0.05f) / (lo + 0.05f)
    }

    @Test
    fun skeletonBarsStandOutFromTheBackgroundInBothThemes() {
        for (dark in listOf(false, true)) {
            val scheme = brandColorScheme(dark)
            val fill = skeletonFill(scheme)
            assertTrue("dark=$dark vs background", contrast(fill, scheme.background) >= 1.3f)
            assertTrue("dark=$dark vs surface", contrast(fill, scheme.surface) >= 1.3f)
        }
    }
}
