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

    private fun slots(holding: Boolean = false, accountScreenUp: Boolean = false, overlayUp: Boolean = false, twoPane: Boolean, chatOpen: Boolean) =
        liveSlots(holding = holding, accountScreenUp = accountScreenUp, overlayUp = overlayUp, twoPane = twoPane, chatOpen = chatOpen)

    @Test
    fun upgradeOrPendingRestoreLeavesEveryStoreAlone() {
        assertNull(slots(holding = true, twoPane = true, chatOpen = true))
        assertNull(slots(holding = true, accountScreenUp = true, twoPane = false, chatOpen = false))
    }

    @Test
    fun anAccountScreenKeepsOnlyThePrimarySlot() {
        // Signed out or deletion pending: an open chat's store is dropped so no account data survives.
        assertEquals(setOf(PaneSlot.Primary), slots(accountScreenUp = true, overlayUp = true, twoPane = true, chatOpen = true))
        assertEquals(setOf(PaneSlot.Primary), slots(accountScreenUp = true, twoPane = false, chatOpen = true))
    }

    @Test
    fun anOverlayKeepsAnOpenChatsStore() {
        assertEquals(setOf(PaneSlot.Primary, PaneSlot.Detail), slots(overlayUp = true, twoPane = true, chatOpen = true))
        assertEquals(setOf(PaneSlot.Primary, PaneSlot.Detail), slots(overlayUp = true, twoPane = false, chatOpen = true))
        assertEquals(setOf(PaneSlot.Primary), slots(overlayUp = true, twoPane = true, chatOpen = false))
    }

    @Test
    fun twoPaneKeepsTheListAndAnOpenChat() {
        assertEquals(setOf(PaneSlot.Primary, PaneSlot.Detail), slots(twoPane = true, chatOpen = true))
        assertEquals(setOf(PaneSlot.Primary), slots(twoPane = true, chatOpen = false))
    }

    @Test
    fun singlePaneKeepsOnlyTheScreenShown() {
        assertEquals(setOf(PaneSlot.Detail), slots(twoPane = false, chatOpen = true))
        assertEquals(setOf(PaneSlot.Primary), slots(twoPane = false, chatOpen = false))
    }
}
