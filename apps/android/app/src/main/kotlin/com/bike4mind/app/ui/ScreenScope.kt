package com.bike4mind.app.ui

import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.remember
import androidx.lifecycle.ViewModel
import androidx.lifecycle.ViewModelStore
import androidx.lifecycle.ViewModelStoreOwner
import androidx.lifecycle.viewmodel.compose.LocalViewModelStoreOwner
import androidx.lifecycle.viewmodel.compose.viewModel

/** Where a screen sits when two can be visible at once: the list pane, or the detail pane beside it. */
internal enum class PaneSlot { Primary, Detail }

/**
 * Holds one view model store per visible pane. Itself Activity-scoped, so the panes' view models survive
 * rotation; moving a slot to a screen with a different key clears only that slot's previous store, which is
 * what stops a closed chat's realtime socket and drops one account's data when another signs in. A slot that
 * stops being shown is cleared by [retainOnly], which AppRoot calls with the slots it currently shows.
 */
internal class ScreenStores : ViewModel() {
    private val slots = mutableMapOf<PaneSlot, Pair<Any, ViewModelStore>>()

    fun storeFor(slot: PaneSlot, key: Any): ViewModelStore {
        val held = slots[slot]
        if (held != null && held.first == key) return held.second
        held?.second?.clear()
        return ViewModelStore().also { slots[slot] = key to it }
    }

    fun retainOnly(live: Set<PaneSlot>) {
        val dropped = slots.keys - live
        dropped.forEach { slots.remove(it)?.second?.clear() }
    }

    override fun onCleared() {
        slots.values.forEach { it.second.clear() }
        slots.clear()
    }
}

/** The Activity-scoped [ScreenStores] that every [ScreenScope] in AppRoot shares. */
@Composable
internal fun rememberScreenStores(): ScreenStores = viewModel { ScreenStores() }

/** Gives [content] view models that live exactly as long as [key] stays the screen shown in [slot]. */
@Composable
internal fun ScreenScope(key: Any, slot: PaneSlot = PaneSlot.Primary, content: @Composable () -> Unit) {
    val stores = rememberScreenStores()
    val owner = remember(stores, slot, key) {
        val store = stores.storeFor(slot, key)
        object : ViewModelStoreOwner {
            override val viewModelStore = store
        }
    }
    CompositionLocalProvider(LocalViewModelStoreOwner provides owner, content = content)
}
