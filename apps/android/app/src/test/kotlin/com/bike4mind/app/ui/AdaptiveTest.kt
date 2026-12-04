package com.bike4mind.app.ui

import androidx.compose.ui.unit.dp
import org.junit.Assert.assertEquals
import org.junit.Test

class AdaptiveTest {
    @Test
    fun widthClassFollowsTheMaterialBreakpoints() {
        assertEquals(WidthClass.Compact, widthClassOf(599.dp))
        assertEquals(WidthClass.Medium, widthClassOf(600.dp))
        assertEquals(WidthClass.Medium, widthClassOf(839.dp))
        assertEquals(WidthClass.Expanded, widthClassOf(840.dp))
    }
}
