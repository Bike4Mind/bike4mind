package com.bike4mind.app.ui

import androidx.compose.ui.unit.dp
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class AdaptiveTest {
    @Test
    fun widthClassFollowsTheMaterialBreakpoints() {
        assertEquals(WidthClass.Compact, widthClassOf(599.dp))
        assertEquals(WidthClass.Medium, widthClassOf(600.dp))
        assertEquals(WidthClass.Medium, widthClassOf(839.dp))
        assertEquals(WidthClass.Expanded, widthClassOf(840.dp))
    }

    @Test
    fun upgradeOrPendingRestoreLeavesEveryStoreAlone() {
        assertNull(liveSlots(holding = true, otherScreenUp = false, twoPane = true, chatOpen = true))
        assertNull(liveSlots(holding = true, otherScreenUp = true, twoPane = false, chatOpen = false))
    }

    @Test
    fun anotherScreenKeepsOnlyThePrimarySlot() {
        // Signed out, settings, brief, studio and artifacts all land here, so an open chat's store is dropped.
        assertEquals(setOf(PaneSlot.Primary), liveSlots(holding = false, otherScreenUp = true, twoPane = true, chatOpen = true))
        assertEquals(setOf(PaneSlot.Primary), liveSlots(holding = false, otherScreenUp = true, twoPane = false, chatOpen = true))
    }

    @Test
    fun twoPaneKeepsTheListAndAnOpenChat() {
        assertEquals(setOf(PaneSlot.Primary, PaneSlot.Detail), liveSlots(holding = false, otherScreenUp = false, twoPane = true, chatOpen = true))
        assertEquals(setOf(PaneSlot.Primary), liveSlots(holding = false, otherScreenUp = false, twoPane = true, chatOpen = false))
    }

    @Test
    fun singlePaneKeepsOnlyTheScreenShown() {
        assertEquals(setOf(PaneSlot.Detail), liveSlots(holding = false, otherScreenUp = false, twoPane = false, chatOpen = true))
        assertEquals(setOf(PaneSlot.Primary), liveSlots(holding = false, otherScreenUp = false, twoPane = false, chatOpen = false))
    }
}
