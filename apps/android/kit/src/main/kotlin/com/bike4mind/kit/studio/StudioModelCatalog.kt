package com.bike4mind.kit.studio

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock

/**
 * The Studio model lists, kept for the session so the create bar draws its models on its first frame instead of
 * refetching them on every open. Stale-while-revalidate: [lists] is read at once and [refresh] loads at most once per
 * [maxAgeMillis] per kind unless forced. Twin of apps/ios B4MKit/Studio/StudioModelCatalog.swift; the app graph is
 * already one per server, so the lists are keyed by account only.
 */
class StudioModelCatalog(
    private val fetch: suspend (GenerationKind) -> List<GenerationModel>,
    private val resolveUserId: suspend () -> String?,
    private val now: () -> Long = System::currentTimeMillis,
    private val maxAgeMillis: Long = DEFAULT_MAX_AGE_MILLIS,
) {
    private data class Entry(val models: List<GenerationModel>, val loadedAt: Long)

    private val entries = MutableStateFlow<Map<GenerationKind, Entry>>(emptyMap())
    private val mutableLists = MutableStateFlow<Map<GenerationKind, List<GenerationModel>>>(emptyMap())

    /** The lists loaded so far; a kind is missing until its first load succeeds. */
    val lists: StateFlow<Map<GenerationKind, List<GenerationModel>>> = mutableLists.asStateFlow()

    private val locks = GenerationKind.entries.associateWith { Mutex() }
    @Volatile private var storedUserId: String? = null

    // Bumped by invalidate() so a fetch already running cannot repopulate the cleared lists.
    @Volatile private var generation = 0

    /**
     * Loads [kind]'s list unless a fresh one is stored. Concurrent callers wait for one request. A failed or empty
     * load keeps whatever is stored, so a stale list still beats none.
     */
    suspend fun refresh(kind: GenerationKind, force: Boolean = false) {
        // No user can be a transient refresh failure; the session ending clears the lists through invalidate().
        val userId = resolveUserId() ?: return
        locks.getValue(kind).withLock {
            if (storedUserId != userId) {
                store(emptyMap())
                storedUserId = userId
            }
            val entry = entries.value[kind]
            if (!force && entry != null && now() - entry.loadedAt < maxAgeMillis) return
            val startedIn = generation
            val loaded = try {
                fetch(kind)
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (failed: Exception) {
                return
            }
            if (generation != startedIn || storedUserId != userId || loaded.isEmpty()) return
            store(entries.value + (kind to Entry(loaded, now())))
        }
    }

    /** Forgets every list. Called when the session ends: the lists depend on the account's admitted models. */
    fun invalidate() {
        generation++
        storedUserId = null
        store(emptyMap())
    }

    private fun store(value: Map<GenerationKind, Entry>) {
        entries.value = value
        mutableLists.update { value.mapValues { it.value.models } }
    }

    companion object {
        /** A model list changes with a deployment or a plan change, not within a sitting. */
        const val DEFAULT_MAX_AGE_MILLIS = 10 * 60 * 1000L
    }
}
