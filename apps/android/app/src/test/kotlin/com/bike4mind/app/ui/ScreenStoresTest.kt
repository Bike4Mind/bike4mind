package com.bike4mind.app.ui

import androidx.lifecycle.ViewModel
import androidx.lifecycle.ViewModelProvider
import androidx.lifecycle.ViewModelStore
import org.junit.Assert.assertEquals
import org.junit.Assert.assertSame
import org.junit.Test

class ScreenStoresTest {
    private class Counting : ViewModel() {
        var cleared = 0

        override fun onCleared() {
            cleared++
        }
    }

    private val factory = object : ViewModelProvider.Factory {
        @Suppress("UNCHECKED_CAST")
        override fun <T : ViewModel> create(modelClass: Class<T>): T = when (modelClass) {
            Counting::class.java -> Counting() as T
            ScreenStores::class.java -> ScreenStores() as T
            else -> error("unexpected $modelClass")
        }
    }

    private val host = ViewModelStore()
    private val stores = ViewModelProvider(host, factory)[ScreenStores::class.java]

    private fun modelIn(slot: PaneSlot, key: Any): Counting = ViewModelProvider(stores.storeFor(slot, key), factory)[Counting::class.java]

    @Test
    fun theSameKeyKeepsTheSlotsStore() {
        val chat = modelIn(PaneSlot.Detail, "chat-1")

        assertSame(chat, modelIn(PaneSlot.Detail, "chat-1"))
        assertEquals(0, chat.cleared)
    }

    @Test
    fun aKeyChangeInOneSlotLeavesTheOtherAlone() {
        val list = modelIn(PaneSlot.Primary, "sessions")
        val chat = modelIn(PaneSlot.Detail, "chat-1")

        modelIn(PaneSlot.Primary, "settings")

        assertEquals(1, list.cleared)
        assertEquals(0, chat.cleared)
    }

    @Test
    fun aKeyChangeClearsThatSlotsPreviousStore() {
        val first = modelIn(PaneSlot.Detail, "chat-1")

        modelIn(PaneSlot.Detail, "chat-2")

        assertEquals(1, first.cleared)
    }

    @Test
    fun retainOnlyClearsEverySlotNoLongerShown() {
        val list = modelIn(PaneSlot.Primary, "sessions")
        val chat = modelIn(PaneSlot.Detail, "chat-1")

        stores.retainOnly(setOf(PaneSlot.Primary))

        assertEquals(0, list.cleared)
        assertEquals(1, chat.cleared)
        assertEquals(0, modelIn(PaneSlot.Detail, "chat-1").cleared)
    }

    @Test
    fun clearingTheHostClearsEverySlot() {
        val list = modelIn(PaneSlot.Primary, "sessions")
        val chat = modelIn(PaneSlot.Detail, "chat-1")

        host.clear()

        assertEquals(1, list.cleared)
        assertEquals(1, chat.cleared)
    }
}
