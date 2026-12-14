package com.bike4mind.app.ui

import android.content.res.Configuration
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.ListItem
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TopAppBar
import androidx.compose.material3.pulltorefresh.PullToRefreshBox
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.tooling.preview.Preview
import androidx.lifecycle.ViewModel
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.viewModelScope
import androidx.lifecycle.viewmodel.compose.viewModel
import com.bike4mind.app.AppGraph
import com.bike4mind.app.R
import com.bike4mind.kit.lakes.Lake
import com.bike4mind.kit.lakes.LakeError
import com.bike4mind.kit.lakes.LakeListState

class LakeListViewModel(graph: AppGraph) : ViewModel() {
    val controller = graph.lakeList(viewModelScope)
}

/**
 * The data lakes the user can read, each opening its files. Read-only. [openLakeId] is AppRoot's, so a lake link
 * lands straight on the lake and Back still steps out to this list.
 */
@Composable
fun LakeListRoute(
    graph: AppGraph,
    openLakeId: String?,
    onOpenLake: (String?) -> Unit,
    onBack: () -> Unit,
    modifier: Modifier = Modifier,
) {
    // Scoped by AppRoot's ScreenScope: a sign-out clears it with everything else the account saw.
    val model = viewModel { LakeListViewModel(graph) }
    val controller = model.controller
    val state by controller.state.collectAsStateWithLifecycle()
    // Above the early return below, so the scroll position survives opening a lake and coming back.
    val listState = rememberLazyListState()

    openLakeId?.let { id ->
        BackHandler { onOpenLake(null) }
        LakeDetailScreen(graph = graph, lakeId = id, onBack = { onOpenLake(null) })
        return
    }
    // Loaded only once the list itself shows, so a lake link does not also fetch every lake behind it.
    LaunchedEffect(controller) { controller.load() }

    LakeListScreen(
        state = state,
        onOpenLake = { onOpenLake(it) },
        onRefresh = controller::refresh,
        onBack = onBack,
        modifier = modifier,
        listState = listState,
    )
}

/** The lake list with its top bar, drawn from [state] alone. */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun LakeListScreen(
    state: LakeListState,
    onOpenLake: (String) -> Unit,
    onRefresh: () -> Unit,
    onBack: () -> Unit,
    modifier: Modifier = Modifier,
    listState: LazyListState = rememberLazyListState(),
) {
    Scaffold(
        modifier = modifier,
        topBar = {
            TopAppBar(
                title = { TopBarTitle(stringResource(R.string.lakes_title)) },
                navigationIcon = { TopBarBackButton(onClick = onBack, modifier = Modifier.testTag("lakes-back-btn")) },
            )
        },
    ) { padding ->
        LakeListContent(
            state = state,
            onRefresh = onRefresh,
            onOpen = onOpenLake,
            listState = listState,
            modifier = Modifier.padding(padding),
        )
    }
}

/** The list's states, apart from the controller so tests can draw each one. */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun LakeListContent(
    state: LakeListState,
    onRefresh: () -> Unit,
    onOpen: (String) -> Unit,
    modifier: Modifier = Modifier,
    listState: LazyListState = rememberLazyListState(),
) {
    Box(modifier = modifier.fillMaxSize()) {
        val error = state.error
        when {
            state.lakes.isEmpty() && (state.loading || (!state.loaded && error == null)) -> Centered(tag = "lakes-loading") {
                Column(horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(Spacing.m)) {
                    CircularProgressIndicator()
                    Text(stringResource(R.string.lakes_loading))
                }
            }
            state.lakes.isEmpty() && error != null -> Notice(
                title = stringResource(R.string.lakes_load_failed),
                body = lakeErrorMessage(error),
                tag = "lakes-error",
                liveRegion = LiveRegionMode.Assertive,
                action = if (error.isRetryable) stringResource(R.string.action_try_again) to onRefresh else null,
                actionTag = "lakes-retry-btn",
            )
            state.lakes.isEmpty() -> Notice(
                title = stringResource(R.string.lakes_empty_title),
                body = stringResource(R.string.lakes_empty_body),
                tag = "lakes-empty",
            )
            else -> PullToRefreshBox(
                isRefreshing = state.loading,
                onRefresh = rememberRefreshHaptic(state.loading, state.error != null, onRefresh),
                modifier = Modifier.fillMaxSize(),
            ) {
                LazyColumn(state = listState, modifier = Modifier.fillMaxSize().readableWidth().testTag("lakes-list")) {
                    if (error != null) {
                        item(key = "refresh-failed") {
                            Text(
                                lakeErrorMessage(error),
                                modifier = Modifier.fillMaxWidth().padding(Spacing.m).testTag("lakes-refresh-error"),
                                color = MaterialTheme.colorScheme.error,
                            )
                        }
                    }
                    items(state.lakes, key = { it.id }) { lake ->
                        LakeRow(lake, onClick = { onOpen(lake.id) })
                        HorizontalDivider()
                    }
                }
            }
        }
    }
}

@Composable
private fun LakeRow(lake: Lake, onClick: () -> Unit) {
    val files = pluralStringResource(R.plurals.lakes_file_count, lake.fileCount, lake.fileCount)
    val builtIn = stringResource(R.string.lakes_built_in)
    val description = if (lake.builtIn) "${lake.name}, $files, $builtIn" else "${lake.name}, $files"
    ListItem(
        headlineContent = { Text(lake.name, maxLines = 1) },
        supportingContent = { Text(files, maxLines = 1) },
        trailingContent = if (lake.builtIn) {
            {
                Surface(color = MaterialTheme.colorScheme.secondaryContainer, shape = MaterialTheme.shapes.small) {
                    Text(builtIn, style = MaterialTheme.typography.labelMedium, modifier = Modifier.padding(horizontal = Spacing.s, vertical = Spacing.xs).testTag("lakes-built-in-${lake.id}"))
                }
            }
        } else {
            null
        },
        modifier = Modifier
            .fillMaxWidth()
            .clickable(onClick = onClick)
            .semantics { contentDescription = description }
            .testTag("lakes-row-${lake.id}"),
    )
}

@Composable
internal fun lakeErrorMessage(error: LakeError): String = when (error) {
    LakeError.Offline -> stringResource(R.string.lakes_error_offline)
    LakeError.NotFound -> stringResource(R.string.lakes_error_not_found)
    LakeError.RateLimited -> stringResource(R.string.lakes_error_rate_limited)
    LakeError.Unreadable -> stringResource(R.string.lakes_error_unreadable)
    is LakeError.Server -> stringResource(R.string.lakes_error_server, error.status)
}

private val PREVIEW_LAKES = listOf(
    Lake(id = "l1", name = "Product docs", builtIn = true, fileCount = 42, totalSizeBytes = 8_400_000, isPublic = false, canManage = false),
    Lake(id = "l2", name = "Research notes", builtIn = false, fileCount = 7, totalSizeBytes = 1_200_000, isPublic = false, canManage = true),
    Lake(id = "l3", name = "Support tickets", builtIn = false, fileCount = 1, totalSizeBytes = 64_000, isPublic = true, canManage = true),
)

@Composable
private fun LakeListPreview(state: LakeListState) {
    B4MTheme {
        LakeListScreen(state = state, onOpenLake = {}, onRefresh = {}, onBack = {})
    }
}

@Preview(name = "Loaded", showBackground = true)
@Preview(name = "Loaded, dark", showBackground = true, uiMode = Configuration.UI_MODE_NIGHT_YES)
@Composable
private fun LakeListLoadedPreview() {
    LakeListPreview(LakeListState(lakes = PREVIEW_LAKES, loaded = true))
}

@Preview(name = "Refresh failed", showBackground = true)
@Composable
private fun LakeListRefreshFailedPreview() {
    LakeListPreview(LakeListState(lakes = PREVIEW_LAKES, loaded = true, error = LakeError.Offline))
}

@Preview(name = "Loading", showBackground = true)
@Preview(name = "Loading, dark", showBackground = true, uiMode = Configuration.UI_MODE_NIGHT_YES)
@Composable
private fun LakeListLoadingPreview() {
    LakeListPreview(LakeListState(loading = true))
}

@Preview(name = "Empty", showBackground = true)
@Preview(name = "Empty, dark", showBackground = true, uiMode = Configuration.UI_MODE_NIGHT_YES)
@Composable
private fun LakeListEmptyPreview() {
    LakeListPreview(LakeListState(loaded = true))
}

@Preview(name = "Load failed", showBackground = true)
@Preview(name = "Load failed, dark", showBackground = true, uiMode = Configuration.UI_MODE_NIGHT_YES)
@Composable
private fun LakeListFailedPreview() {
    LakeListPreview(LakeListState(loaded = true, error = LakeError.Offline))
}
