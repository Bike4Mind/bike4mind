package com.bike4mind.app.ui

import android.content.res.Configuration
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListScope
import androidx.compose.foundation.lazy.items
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.ExtendedFloatingActionButton
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.ListItem
import androidx.compose.material3.ListItemDefaults
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TopAppBar
import androidx.compose.material3.pulltorefresh.PullToRefreshBox
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.tooling.preview.Preview
import androidx.lifecycle.ViewModel
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.viewModelScope
import androidx.lifecycle.viewmodel.compose.viewModel
import com.bike4mind.app.AppGraph
import com.bike4mind.app.R
import com.bike4mind.client.models.GetClientConfigResponse200
import com.bike4mind.kit.artifacts.ArtifactError
import com.bike4mind.kit.networking.UpgradeRequiredException
import com.bike4mind.kit.sessions.SessionPage
import com.bike4mind.kit.sessions.SessionSummary
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch

data class SessionListState(
    val sessions: List<SessionSummary> = emptyList(),
    val nextCursor: String? = null,
    val loading: Boolean = false,
    /** A load of the first page is in flight (a pull, or the first load); a next page is [loading] alone. */
    val refreshing: Boolean = false,
    val loadFailed: Boolean = false,
    /** The failed load was of the first page, so a retry refreshes; otherwise it fetches the next page again. */
    val failedOnFirstPage: Boolean = false,
    /** Why the last load failed; [ArtifactError.isRetryable] decides whether Try again is offered. */
    val loadError: ArtifactError? = null,
    /** A page has loaded at least once, so an empty [sessions] means the account has none rather than not yet known. */
    val loaded: Boolean = false,
    /** The user's default model from client-config; null until it loads (or when it could not). */
    val defaultModel: String? = null,
    /** `features.artifacts` from client-config; false until it loads, so the entry never shows for a disabled feature. */
    val artifactsEnabled: Boolean = false,
    val lakesEnabled: Boolean = false,
)

class SessionListViewModel internal constructor(
    private val listPage: suspend (cursor: String?) -> SessionPage,
    private val clientConfig: suspend () -> GetClientConfigResponse200,
    scope: CoroutineScope,
) : ViewModel(scope) {
    constructor(graph: AppGraph) : this(
        listPage = { cursor -> graph.sessions.list(cursor) },
        clientConfig = { graph.clientConfig() },
        scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate),
    )

    private val mutableState = MutableStateFlow(SessionListState())
    val state: StateFlow<SessionListState> = mutableState.asStateFlow()

    private var configLoaded = false
    private var configJob: Job? = null

    // A refresh asked for mid-load runs once that load ends, so a chat created meanwhile still reaches the list.
    private var refreshQueued = false

    init {
        refresh()
    }

    /** Client-config drives the Artifacts entry and the default model; refetched by [refresh] until one load succeeds. */
    private fun loadConfig() {
        if (configLoaded || configJob?.isActive == true) return
        configJob = viewModelScope.launch {
            val config = try {
                clientConfig()
            } catch (upgrade: UpgradeRequiredException) {
                null
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (failure: Exception) {
                null
            }
            configLoaded = config != null
            mutableState.update { it.copy(defaultModel = config?.models?.defaultId, artifactsEnabled = config?.features?.artifacts == true, lakesEnabled = config?.features?.dataLakes == true) }
        }
    }

    fun refresh() {
        loadConfig()
        load(cursor = null)
    }

    fun loadMore() {
        val cursor = state.value.nextCursor ?: return
        load(cursor)
    }

    private fun load(cursor: String?) {
        if (state.value.loading) {
            if (cursor == null) refreshQueued = true
            return
        }
        mutableState.update { it.copy(loading = true, refreshing = cursor == null, loadFailed = false, failedOnFirstPage = false, loadError = null) }
        viewModelScope.launch {
            try {
                val page = listPage(cursor)
                mutableState.update {
                    it.copy(
                        sessions = if (cursor == null) page.sessions else it.sessions + page.sessions,
                        nextCursor = page.nextCursor,
                        loading = false,
                        refreshing = false,
                        loaded = true,
                    )
                }
            } catch (upgrade: UpgradeRequiredException) {
                mutableState.update { it.copy(loading = false, refreshing = false) }
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (failure: Exception) {
                mutableState.update { it.copy(loading = false, refreshing = false, loadFailed = true, failedOnFirstPage = cursor == null, loadError = ArtifactError.from(failure)) }
            }
            if (refreshQueued) {
                refreshQueued = false
                load(cursor = null)
            }
        }
    }
}

/**
 * The session list wired to the app: the view model, the refresh signal and the pending shares row. The screen
 * itself is [SessionListScreen].
 */
@Composable
fun SessionListRoute(
    graph: AppGraph,
    onOpen: (String) -> Unit,
    onNewChat: () -> Unit,
    onOpenBrief: () -> Unit,
    onOpenStudio: () -> Unit,
    onOpenArtifacts: () -> Unit,
    onOpenLakes: () -> Unit,
    onOpenSettings: () -> Unit,
    selectedId: String? = null,
    refreshSignal: Int = 0,
) {
    // Scoped by AppRoot's ScreenScope: a sign-out clears it, so the next account never sees this list.
    val model = viewModel { SessionListViewModel(graph) }
    val state by model.state.collectAsStateWithLifecycle()
    // A bump reloads the list (a chat beside it was just created); the value it starts at is already shown.
    var seenRefresh by rememberSaveable { mutableIntStateOf(refreshSignal) }
    LaunchedEffect(refreshSignal) {
        if (refreshSignal != seenRefresh) {
            seenRefresh = refreshSignal
            model.refresh()
        }
    }
    SessionListScreen(
        state = state,
        onOpen = onOpen,
        onNewChat = onNewChat,
        onOpenBrief = onOpenBrief,
        onOpenStudio = onOpenStudio,
        onOpenArtifacts = onOpenArtifacts,
        onOpenLakes = onOpenLakes,
        onOpenSettings = onOpenSettings,
        onLoadMore = model::loadMore,
        onRefresh = model::refresh,
        selectedId = selectedId,
        pendingShares = { PendingShares(graph) },
    )
}

/** The notebooks list with its top bar and New chat button. [pendingShares] is drawn as the list's first row. */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun SessionListScreen(
    state: SessionListState,
    onOpen: (String) -> Unit,
    onNewChat: () -> Unit,
    onOpenBrief: () -> Unit,
    onOpenStudio: () -> Unit,
    onOpenArtifacts: () -> Unit,
    onOpenLakes: () -> Unit,
    onOpenSettings: () -> Unit,
    onLoadMore: () -> Unit,
    onRefresh: () -> Unit,
    modifier: Modifier = Modifier,
    selectedId: String? = null,
    pendingShares: @Composable () -> Unit = {},
) {
    Scaffold(
        modifier = modifier,
        topBar = {
            TopAppBar(
                title = { TopBarTitle(stringResource(R.string.sessions_title)) },
                actions = {
                    TopBarIconButton(icon = R.drawable.ic_today, label = stringResource(R.string.sessions_brief), onClick = onOpenBrief, modifier = Modifier.testTag("sessions-brief-btn"))
                    if (state.artifactsEnabled) {
                        TopBarIconButton(icon = R.drawable.ic_widgets, label = stringResource(R.string.sessions_artifacts), onClick = onOpenArtifacts, modifier = Modifier.testTag("sessions-artifacts-btn"))
                    }
                    if (state.lakesEnabled) {
                        TopBarIconButton(icon = R.drawable.ic_lakes, label = stringResource(R.string.sessions_lakes), onClick = onOpenLakes, modifier = Modifier.testTag("sessions-lakes-btn"))
                    }
                    TopBarIconButton(icon = R.drawable.ic_photo_library, label = stringResource(R.string.sessions_studio), onClick = onOpenStudio, modifier = Modifier.testTag("sessions-studio-btn"))
                    TopBarIconButton(icon = R.drawable.ic_settings, label = stringResource(R.string.sessions_settings), onClick = onOpenSettings, modifier = Modifier.testTag("sessions-settings-btn"))
                },
            )
        },
        floatingActionButton = {
            ExtendedFloatingActionButton(onClick = onNewChat, modifier = Modifier.testTag("sessions-new-conversation-btn")) { Text(stringResource(R.string.sessions_new_chat)) }
        },
    ) { padding ->
        SessionListBody(
            state = state,
            onOpen = onOpen,
            onLoadMore = onLoadMore,
            onRefresh = onRefresh,
            modifier = Modifier.padding(padding),
            selectedId = selectedId,
            leadingItems = { item(key = "pending-shares") { pendingShares() } },
        )
    }
}

/** The search field over the session list; owns the query so it survives rotation and recreation. */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun SessionListBody(
    state: SessionListState,
    onOpen: (String) -> Unit,
    onLoadMore: () -> Unit,
    onRefresh: () -> Unit = {},
    modifier: Modifier = Modifier,
    leadingItems: LazyListScope.() -> Unit = {},
    selectedId: String? = null,
) {
    var query by rememberSaveable { mutableStateOf("") }
    val searching = SessionSearch.isActive(query)
    val visibleSessions = remember(state.sessions, query) { SessionSearch.filter(state.sessions, query) }
    Column(modifier = modifier.fillMaxSize()) {
        OutlinedTextField(
            value = query,
            onValueChange = { query = it },
            singleLine = true,
            placeholder = { Text(stringResource(R.string.sessions_search_hint)) },
            trailingIcon = {
                if (query.isNotEmpty()) {
                    TextButton(onClick = { query = "" }, modifier = Modifier.testTag("sessions-search-clear-btn")) { Text(stringResource(R.string.sessions_search_clear)) }
                }
            },
            modifier = Modifier.fillMaxWidth().padding(horizontal = Spacing.m, vertical = Spacing.s).testTag("sessions-search-field"),
        )
        // A list that has never loaded shows skeleton rows instead of the pull indicator.
        val loadingLabel = stringResource(R.string.sessions_loading)
        val openLabel = stringResource(R.string.sessions_open_action)
        PullToRefreshBox(
            isRefreshing = state.refreshing && (state.sessions.isNotEmpty() || state.loaded),
            onRefresh = rememberRefreshHaptic(state.refreshing, state.loadFailed, onRefresh),
            modifier = Modifier.fillMaxWidth().weight(1f).testTag("sessions-pull-refresh"),
        ) {
            LazyColumn(modifier = Modifier.fillMaxSize().testTag("sessions-list")) {
                leadingItems()
                val failedEmpty = state.loadFailed && state.sessions.isEmpty()
                val empty = state.loaded && !state.loadFailed && state.sessions.isEmpty() && state.nextCursor == null
                // Skipped beside the viewport-high notices so they centre instead of sitting one row low.
                state.defaultModel?.takeUnless { failedEmpty || empty }?.let { defaultModel ->
                    item {
                        Text(
                            text = stringResource(R.string.sessions_default_model, defaultModel),
                            style = MaterialTheme.typography.labelMedium,
                            modifier = Modifier.padding(horizontal = Spacing.m, vertical = Spacing.s),
                        )
                    }
                }
                if (state.loading && !state.loaded && !state.loadFailed && state.sessions.isEmpty()) {
                    skeletonRows(loadingLabel = loadingLabel, tag = "sessions-skeleton")
                }
                if (failedEmpty) {
                    item(key = "error") {
                        Box(modifier = Modifier.fillParentMaxSize()) {
                            Notice(
                                title = stringResource(R.string.sessions_load_failed),
                                body = loadFailedBody(state.loadError),
                                tag = "sessions-error",
                                action = if (state.loadError.retryable) stringResource(R.string.action_try_again) to onRefresh else null,
                                actionTag = "sessions-retry-btn",
                                liveRegion = LiveRegionMode.Assertive,
                            )
                        }
                    }
                }
                // Composed before any failure, so a failed refresh is a text change TalkBack announces.
                if (state.sessions.isNotEmpty()) {
                    item(key = "error-inline-top") {
                        InlineLoadError(failed = state.loadFailed && state.failedOnFirstPage, retryable = state.loadError.retryable, onRetry = onRefresh)
                    }
                }
                if (empty) {
                    item(key = "empty") {
                        Box(modifier = Modifier.fillParentMaxSize()) {
                            Notice(
                                title = stringResource(R.string.sessions_empty_title),
                                body = stringResource(R.string.sessions_empty_body),
                                tag = "sessions-empty",
                            )
                        }
                    }
                }
                if (searching && state.sessions.isNotEmpty() && visibleSessions.isEmpty() && state.nextCursor == null && !state.loading) {
                    item(key = "no-matches") {
                        Text(
                            text = stringResource(R.string.sessions_no_matches, SessionSearch.normalized(query)),
                            style = MaterialTheme.typography.bodyLarge,
                            modifier = Modifier.fillMaxWidth().padding(Spacing.l).testTag("sessions-no-matches"),
                        )
                    }
                }
                items(visibleSessions, key = { it.id }) { session ->
                    val selected = session.id == selectedId
                    ListItem(
                        headlineContent = { Text(session.title, maxLines = 1, overflow = TextOverflow.Ellipsis) },
                        supportingContent = session.lastUsedModel?.let { usedModel -> { Text(usedModel, maxLines = 1, overflow = TextOverflow.Ellipsis) } },
                        colors = if (selected) ListItemDefaults.colors(containerColor = MaterialTheme.colorScheme.secondaryContainer) else ListItemDefaults.colors(),
                        modifier = Modifier.fillMaxWidth().then(
                            // Selection semantics only where a row can be selected (beside the open chat); a phone list just opens.
                            if (selectedId != null) {
                                Modifier.selectable(selected = selected, role = Role.Button, onClick = { onOpen(session.id) })
                            } else {
                                Modifier.clickable(onClickLabel = openLabel, role = Role.Button, onClick = { onOpen(session.id) })
                            },
                        ).testTag("sessions-row-${session.id}"),
                    )
                    HorizontalDivider()
                }
                // Pages keep loading while a query is active, so older notebooks that match surface as they arrive.
                // Keyed so an error row appearing above it does not recreate it and refire the load.
                if (state.nextCursor != null) {
                    item(key = "load-more") {
                        LaunchedEffect(state.sessions.size) { onLoadMore() }
                    }
                }
                // A failed next page leaves sessions.size unchanged, so the sentinel never refires; this retry is the way back.
                val nextPageFailed = state.loadFailed && !state.failedOnFirstPage
                if (state.sessions.isNotEmpty() && (state.nextCursor != null || nextPageFailed)) {
                    item(key = "error-inline-bottom") {
                        InlineLoadError(failed = nextPageFailed, retryable = state.loadError.retryable, onRetry = onLoadMore)
                    }
                }
            }
        }
    }
}

/** A failure with no recorded cause is treated as retryable, like an offline one. */
private val ArtifactError?.retryable: Boolean
    get() = this?.isRetryable != false

@Composable
private fun loadFailedBody(error: ArtifactError?): String? = when {
    error == null || error == ArtifactError.Offline -> stringResource(R.string.sessions_load_failed_body)
    error == ArtifactError.RateLimited -> stringResource(R.string.sessions_load_failed_rate_limited_body)
    error.isRetryable -> stringResource(R.string.sessions_load_failed_later_body)
    else -> null
}

@Composable
private fun InlineLoadError(failed: Boolean, retryable: Boolean, onRetry: () -> Unit) {
    Row(
        modifier = Modifier.fillMaxWidth().then(
            if (failed) Modifier.padding(horizontal = Spacing.m, vertical = Spacing.s).testTag("sessions-error-inline") else Modifier,
        ),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        LiveRegionText(
            text = if (failed) stringResource(R.string.sessions_load_failed) else null,
            mode = LiveRegionMode.Assertive,
            modifier = Modifier.weight(1f),
            color = MaterialTheme.colorScheme.error,
        )
        if (failed && retryable) TextButton(onClick = onRetry, modifier = Modifier.testTag("sessions-retry-btn")) { Text(stringResource(R.string.action_try_again)) }
    }
}

private val PREVIEW_SESSIONS = listOf(
    SessionSummary(id = "s1", title = "Trip plan for the coast", lastUsedModel = "Claude Sonnet", lastUpdated = "2026-12-10T09:00:00Z"),
    SessionSummary(id = "s2", title = "Quarterly numbers summary", lastUsedModel = "GPT-5", lastUpdated = "2026-12-09T15:30:00Z"),
    SessionSummary(id = "s3", title = "Recipe ideas", lastUsedModel = null, lastUpdated = "2026-12-08T18:10:00Z"),
)

@Composable
private fun SessionListPreview(state: SessionListState, selectedId: String? = null) {
    B4MTheme {
        SessionListScreen(
            state = state,
            onOpen = {},
            onNewChat = {},
            onOpenBrief = {},
            onOpenStudio = {},
            onOpenArtifacts = {},
            onOpenLakes = {},
            onOpenSettings = {},
            onLoadMore = {},
            onRefresh = {},
            selectedId = selectedId,
        )
    }
}

@Preview(name = "Loaded", showBackground = true)
@Preview(name = "Loaded, dark", showBackground = true, uiMode = Configuration.UI_MODE_NIGHT_YES)
@Composable
private fun SessionListLoadedPreview() {
    SessionListPreview(
        SessionListState(sessions = PREVIEW_SESSIONS, loaded = true, defaultModel = "Claude Sonnet", artifactsEnabled = true, lakesEnabled = true),
    )
}

@Preview(name = "Selected beside a chat", showBackground = true)
@Composable
private fun SessionListSelectedPreview() {
    SessionListPreview(SessionListState(sessions = PREVIEW_SESSIONS, loaded = true), selectedId = "s2")
}

@Preview(name = "Loading", showBackground = true)
@Preview(name = "Loading, dark", showBackground = true, uiMode = Configuration.UI_MODE_NIGHT_YES)
@Composable
private fun SessionListLoadingPreview() {
    SessionListPreview(SessionListState(loading = true, refreshing = true))
}

@Preview(name = "Empty", showBackground = true)
@Preview(name = "Empty, dark", showBackground = true, uiMode = Configuration.UI_MODE_NIGHT_YES)
@Composable
private fun SessionListEmptyPreview() {
    SessionListPreview(SessionListState(loaded = true))
}

@Preview(name = "Load failed", showBackground = true)
@Preview(name = "Load failed, dark", showBackground = true, uiMode = Configuration.UI_MODE_NIGHT_YES)
@Composable
private fun SessionListFailedPreview() {
    SessionListPreview(SessionListState(loadFailed = true, failedOnFirstPage = true, loadError = ArtifactError.Offline))
}
