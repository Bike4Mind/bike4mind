package com.bike4mind.kit.lakes

import com.bike4mind.kit.networking.UpgradeRequiredException
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch

data class LakeListState(
    val lakes: List<Lake> = emptyList(),
    val loading: Boolean = false,
    /** True once a load has finished, so an empty list reads as "no lakes" and not as "not loaded". */
    val loaded: Boolean = false,
    val error: LakeError? = null,
)

/** Every lake the caller can read, fetched in one call (the wire walks all pages). [scope] is the screen's. */
class LakeListController(private val backend: LakesBackend, private val scope: CoroutineScope) {
    private val mutableState = MutableStateFlow(LakeListState())
    val state: StateFlow<LakeListState> = mutableState.asStateFlow()
    private var job: Job? = null

    /** First open: loads once. Later calls do nothing; use [refresh]. */
    fun load() {
        if (!state.value.loaded && !state.value.loading) refresh()
    }

    fun refresh() {
        job?.cancel()
        mutableState.update { it.copy(loading = true, error = null) }
        job = scope.launch {
            try {
                val lakes = backend.listLakes()
                mutableState.update { it.copy(lakes = lakes, loading = false, loaded = true) }
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (upgrade: UpgradeRequiredException) {
                // The upgrade screen covers the app; there is nothing to say here.
                mutableState.update { it.copy(loading = false) }
            } catch (failure: Exception) {
                mutableState.update { it.copy(loading = false, error = LakeError.from(failure)) }
            }
        }
    }
}

data class LakeDetailState(
    val lake: Lake? = null,
    val files: List<LakeFile> = emptyList(),
    val nextCursor: String? = null,
    /** True while the lake and its first page are loading. */
    val loading: Boolean = false,
    val loadingMore: Boolean = false,
    val loaded: Boolean = false,
    /** The lake or its first page failed. */
    val error: LakeError? = null,
    /** A next page failed; kept apart from [error] so the rows already shown stay. */
    val moreError: LakeError? = null,
) {
    val canLoadMore: Boolean
        get() = nextCursor != null && !loading && !loadingMore && error == null && moreError == null
}

/** One lake open: its header and its files, paged by cursor. */
class LakeDetailController(private val lakeId: String, private val backend: LakesBackend, private val scope: CoroutineScope) {
    private val mutableState = MutableStateFlow(LakeDetailState())
    val state: StateFlow<LakeDetailState> = mutableState.asStateFlow()
    private var job: Job? = null

    fun load() {
        if (!state.value.loaded && !state.value.loading) refresh()
    }

    /** The lake and page 1 again; also "Try again" after a failed first load. */
    fun refresh() {
        job?.cancel()
        mutableState.update { it.copy(loading = true, loadingMore = false, error = null, moreError = null) }
        job = scope.launch {
            try {
                // coroutineScope, so a failed header surfaces in the catch below instead of failing [scope].
                val (header, page) = coroutineScope {
                    val lake = async { backend.getLake(lakeId) }
                    val page = backend.listFiles(lakeId, cursor = null)
                    lake.await() to page
                }
                mutableState.update {
                    it.copy(lake = header, files = page.items.distinctBy { file -> file.id }, nextCursor = page.nextCursor, loading = false, loaded = true)
                }
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (upgrade: UpgradeRequiredException) {
                mutableState.update { it.copy(loading = false) }
            } catch (failure: Exception) {
                mutableState.update { it.copy(loading = false, error = LakeError.from(failure)) }
            }
        }
    }

    /** The next page; ignored while one is loading, when there is none, or after a failure (use [retryLoadMore]). */
    fun loadMore() {
        val cursor = state.value.nextCursor
        if (cursor == null || !state.value.canLoadMore) return
        fetchMore(cursor)
    }

    fun retryLoadMore() {
        val cursor = state.value.nextCursor ?: return
        if (state.value.loadingMore || state.value.loading) return
        fetchMore(cursor)
    }

    private fun fetchMore(cursor: String) {
        mutableState.update { it.copy(loadingMore = true, moreError = null) }
        job = scope.launch {
            try {
                val page = backend.listFiles(lakeId, cursor)
                // A file uploaded mid-paging can shift a row into the next page; it must not appear twice.
                mutableState.update {
                    val seen = it.files.mapTo(HashSet()) { file -> file.id }
                    // A cursor handed back unchanged would page forever, so it ends the list like the lake loop does.
                    val next = page.nextCursor?.takeIf { next -> next != cursor }
                    it.copy(files = it.files + page.items.filter { file -> seen.add(file.id) }, nextCursor = next, loadingMore = false)
                }
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (upgrade: UpgradeRequiredException) {
                mutableState.update { it.copy(loadingMore = false) }
            } catch (failure: Exception) {
                mutableState.update { it.copy(loadingMore = false, moreError = LakeError.from(failure)) }
            }
        }
    }
}
