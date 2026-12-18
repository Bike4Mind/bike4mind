package com.bike4mind.app.ui

import android.content.res.Configuration
import android.text.format.DateUtils
import android.text.format.Formatter
import androidx.activity.compose.BackHandler
import androidx.annotation.DrawableRes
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
import androidx.compose.material3.Icon
import androidx.compose.material3.ListItem
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Text
import androidx.compose.material3.TopAppBar
import androidx.compose.material3.pulltorefresh.PullToRefreshBox
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.painterResource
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
import com.bike4mind.kit.lakes.LakeDetailState
import com.bike4mind.kit.lakes.LakeError
import com.bike4mind.kit.lakes.LakeFile
import com.bike4mind.kit.lakes.LakeFileKind
import java.time.Instant

class LakeDetailViewModel(graph: AppGraph, lakeId: String) : ViewModel() {
    val controller = graph.lakeDetail(lakeId, viewModelScope).also { it.load() }
}

/**
 * One data lake: its name and size, then its files, paged by cursor as the list nears its end. Owns the controller
 * and which file is open; [LakeDetailScreen] draws the rest.
 */
@Composable
fun LakeDetailRoute(graph: AppGraph, lakeId: String, onBack: () -> Unit, modifier: Modifier = Modifier) {
    // Keyed per lake inside the Lakes screen's store, so rotation keeps the pages already loaded.
    val model = viewModel(key = "lake-$lakeId") { LakeDetailViewModel(graph, lakeId) }
    val controller = model.controller
    val state by controller.state.collectAsStateWithLifecycle()
    // Above the early return below, so the scroll position survives opening a file and coming back.
    val listState = rememberLazyListState()
    var openFileId by rememberSaveable { mutableStateOf<String?>(null) }

    // A file id restored after process death finds no row until page 1 reloads, and is dropped if page 1 lacks it
    // rather than popping the viewer open whenever a later page brings that file in.
    LaunchedEffect(state.loaded) {
        if (state.loaded) openFileId = openFileAfterFirstPage(openFileId, state.files)
    }
    openFileId?.let { id -> state.files.firstOrNull { it.id == id } }?.let { file ->
        BackHandler { openFileId = null }
        LakeFileViewerScreen(graph = graph, lakeId = lakeId, file = file, onBack = { openFileId = null })
        return
    }

    LakeDetailScreen(
        state = state,
        onBack = onBack,
        onRefresh = controller::refresh,
        onLoadMore = controller::loadMore,
        onRetryLoadMore = controller::retryLoadMore,
        onOpenFile = { openFileId = it.id },
        modifier = modifier,
        listState = listState,
    )
}

/** The lake with its top bar, drawn from [state] alone. */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun LakeDetailScreen(
    state: LakeDetailState,
    onBack: () -> Unit,
    onRefresh: () -> Unit,
    onLoadMore: () -> Unit,
    onRetryLoadMore: () -> Unit,
    onOpenFile: (LakeFile) -> Unit,
    modifier: Modifier = Modifier,
    listState: LazyListState = rememberLazyListState(),
) {
    Scaffold(
        modifier = modifier,
        topBar = {
            TopAppBar(
                title = { TopBarTitle(state.lake?.name ?: stringResource(R.string.lakes_title)) },
                navigationIcon = { TopBarBackButton(onClick = onBack, modifier = Modifier.testTag("lake-back-btn")) },
            )
        },
    ) { padding ->
        LakeDetailContent(
            state = state,
            onRefresh = onRefresh,
            onLoadMore = onLoadMore,
            onRetryLoadMore = onRetryLoadMore,
            onOpen = onOpenFile,
            listState = listState,
            modifier = Modifier.padding(padding),
        )
    }
}

/** The lake's states, apart from the controller so tests can draw each one. A null [onOpen] leaves rows inert. */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun LakeDetailContent(
    state: LakeDetailState,
    onRefresh: () -> Unit,
    onLoadMore: () -> Unit,
    onRetryLoadMore: () -> Unit,
    onOpen: ((LakeFile) -> Unit)?,
    modifier: Modifier = Modifier,
    listState: LazyListState = rememberLazyListState(),
) {
    Box(modifier = modifier.fillMaxSize()) {
        val error = state.error
        when {
            state.files.isEmpty() && (state.loading || (!state.loaded && error == null)) -> Centered(tag = "lake-loading") {
                Column(horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(Spacing.m)) {
                    CircularProgressIndicator()
                    Text(stringResource(R.string.lake_loading))
                }
            }
            state.files.isEmpty() && error != null -> Notice(
                title = stringResource(R.string.lake_load_failed),
                body = lakeErrorMessage(error),
                tag = "lake-error",
                liveRegion = LiveRegionMode.Assertive,
                action = if (error.isRetryable) stringResource(R.string.action_try_again) to onRefresh else null,
                actionTag = "lake-retry-btn",
            )
            state.files.isEmpty() -> Notice(
                title = stringResource(R.string.lake_empty_title),
                body = stringResource(R.string.lake_empty_body),
                tag = "lake-empty",
            )
            else -> PullToRefreshBox(
                isRefreshing = state.loading,
                onRefresh = rememberRefreshHaptic(state.loading, state.error != null, onRefresh),
                modifier = Modifier.fillMaxSize(),
            ) {
                LazyColumn(state = listState, modifier = Modifier.fillMaxSize().readableWidth().testTag("lake-files")) {
                    state.lake?.let { lake ->
                        item(key = "summary") {
                            val context = LocalContext.current
                            val files = pluralStringResource(R.plurals.lakes_file_count, lake.fileCount, lake.fileCount)
                            Text(
                                stringResource(R.string.lake_summary, files, Formatter.formatShortFileSize(context, lake.totalSizeBytes)),
                                style = MaterialTheme.typography.bodyMedium,
                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                                modifier = Modifier.fillMaxWidth().padding(horizontal = Spacing.m, vertical = Spacing.s).testTag("lake-summary"),
                            )
                        }
                    }
                    if (error != null) {
                        item(key = "refresh-failed") {
                            Text(
                                lakeErrorMessage(error),
                                modifier = Modifier.fillMaxWidth().padding(Spacing.m).testTag("lake-refresh-error"),
                                color = MaterialTheme.colorScheme.error,
                            )
                        }
                    }
                    items(state.files, key = { it.id }) { file ->
                        LakeFileRow(file, onClick = onOpen?.let { open -> { open(file) } })
                        HorizontalDivider()
                    }
                    if (state.loadingMore) {
                        item(key = "loading-more") {
                            Box(modifier = Modifier.fillMaxWidth().padding(Spacing.m), contentAlignment = Alignment.Center) { CircularProgressIndicator() }
                        }
                    }
                    state.moreError?.let { moreError ->
                        item(key = "load-more-failed") {
                            Column(
                                modifier = Modifier.fillMaxWidth().padding(Spacing.m).testTag("lake-load-more-error"),
                                horizontalAlignment = Alignment.CenterHorizontally,
                                verticalArrangement = Arrangement.spacedBy(Spacing.s),
                            ) {
                                Text(lakeErrorMessage(moreError))
                                if (moreError.isRetryable) {
                                    OutlinedButton(onClick = onRetryLoadMore, modifier = Modifier.testTag("lake-load-more-retry-btn")) { Text(stringResource(R.string.action_try_again)) }
                                }
                            }
                        }
                    }
                    if (state.canLoadMore) {
                        item(key = "load-more") { LaunchedEffect(state.files.size) { onLoadMore() } }
                    }
                }
            }
        }
    }
}

@Composable
private fun LakeFileRow(file: LakeFile, onClick: (() -> Unit)?) {
    val context = LocalContext.current
    val size = Formatter.formatShortFileSize(context, file.fileSize)
    val details = file.createdAt?.let {
        "$size - " + DateUtils.formatDateTime(context, it.toEpochMilli(), DateUtils.FORMAT_SHOW_DATE or DateUtils.FORMAT_ABBREV_MONTH)
    } ?: size
    val description = stringResource(R.string.lake_file_row_description, file.fileName, details)
    ListItem(
        leadingContent = { Icon(painterResource(kindIcon(file.kind)), contentDescription = null) },
        headlineContent = { Text(file.fileName, maxLines = 1) },
        supportingContent = { Text(details, maxLines = 1) },
        modifier = Modifier
            .fillMaxWidth()
            .let { if (onClick != null) it.clickable(onClick = onClick) else it }
            .semantics { contentDescription = description }
            .testTag("lake-file-row-${file.id}"),
    )
}

@DrawableRes
internal fun kindIcon(kind: LakeFileKind): Int = when (kind) {
    LakeFileKind.MARKDOWN, LakeFileKind.TEXT -> R.drawable.ic_file_text
    LakeFileKind.IMAGE -> R.drawable.ic_file_image
    LakeFileKind.PDF -> R.drawable.ic_file_pdf
    LakeFileKind.OTHER -> R.drawable.ic_file_other
}

/** [openFileId] if the loaded first page holds that file, else null. */
internal fun openFileAfterFirstPage(openFileId: String?, files: List<LakeFile>): String? =
    openFileId?.takeIf { id -> files.any { it.id == id } }

private val PREVIEW_LAKE = Lake(
    id = "l1", name = "Product docs", builtIn = false, fileCount = 3, totalSizeBytes = 2_464_000, isPublic = false, canManage = true,
)

private val PREVIEW_FILES = listOf(
    LakeFile("f1", "Onboarding guide.md", "text/markdown", 18_400, null, null, Instant.parse("2026-11-02T09:00:00Z")),
    LakeFile("f2", "Pricing sheet.pdf", "application/pdf", 2_400_000, null, null, Instant.parse("2026-10-14T09:00:00Z")),
    LakeFile("f3", "Release photo.png", "image/png", 45_600, null, null, null),
)

@Composable
private fun LakeDetailPreview(state: LakeDetailState) {
    B4MTheme {
        LakeDetailScreen(state = state, onBack = {}, onRefresh = {}, onLoadMore = {}, onRetryLoadMore = {}, onOpenFile = {})
    }
}

@Preview(name = "Loaded", showBackground = true)
@Preview(name = "Loaded, dark", showBackground = true, uiMode = Configuration.UI_MODE_NIGHT_YES)
@Composable
private fun LakeDetailLoadedPreview() {
    LakeDetailPreview(LakeDetailState(lake = PREVIEW_LAKE, files = PREVIEW_FILES, loaded = true))
}

@Preview(name = "Loading more", showBackground = true)
@Composable
private fun LakeDetailLoadingMorePreview() {
    LakeDetailPreview(LakeDetailState(lake = PREVIEW_LAKE, files = PREVIEW_FILES, nextCursor = "c1", loaded = true, loadingMore = true))
}

@Preview(name = "Next page failed", showBackground = true)
@Composable
private fun LakeDetailNextPageFailedPreview() {
    LakeDetailPreview(LakeDetailState(lake = PREVIEW_LAKE, files = PREVIEW_FILES, nextCursor = "c1", loaded = true, moreError = LakeError.Offline))
}

@Preview(name = "Refresh failed", showBackground = true)
@Composable
private fun LakeDetailRefreshFailedPreview() {
    LakeDetailPreview(LakeDetailState(lake = PREVIEW_LAKE, files = PREVIEW_FILES, loaded = true, error = LakeError.Offline))
}

@Preview(name = "Loading", showBackground = true)
@Preview(name = "Loading, dark", showBackground = true, uiMode = Configuration.UI_MODE_NIGHT_YES)
@Composable
private fun LakeDetailLoadingPreview() {
    LakeDetailPreview(LakeDetailState(loading = true))
}

@Preview(name = "Empty", showBackground = true)
@Preview(name = "Empty, dark", showBackground = true, uiMode = Configuration.UI_MODE_NIGHT_YES)
@Composable
private fun LakeDetailEmptyPreview() {
    LakeDetailPreview(LakeDetailState(lake = PREVIEW_LAKE.copy(fileCount = 0, totalSizeBytes = 0), loaded = true))
}

@Preview(name = "Load failed", showBackground = true)
@Preview(name = "Load failed, dark", showBackground = true, uiMode = Configuration.UI_MODE_NIGHT_YES)
@Composable
private fun LakeDetailFailedPreview() {
    LakeDetailPreview(LakeDetailState(loaded = true, error = LakeError.NotFound))
}
