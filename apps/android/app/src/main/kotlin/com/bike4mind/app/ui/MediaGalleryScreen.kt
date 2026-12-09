package com.bike4mind.app.ui

import android.graphics.Bitmap
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.grid.GridCells
import androidx.compose.foundation.lazy.grid.GridItemSpan
import androidx.compose.foundation.lazy.grid.LazyGridState
import androidx.compose.foundation.lazy.grid.LazyVerticalGrid
import androidx.compose.foundation.lazy.grid.itemsIndexed
import androidx.compose.foundation.lazy.grid.rememberLazyGridState
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Scaffold
import androidx.compose.material3.SegmentedButton
import androidx.compose.material3.SegmentedButtonDefaults
import androidx.compose.material3.SingleChoiceSegmentedButtonRow
import androidx.compose.material3.SnackbarHost
import androidx.compose.material3.SnackbarHostState
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TopAppBar
import androidx.compose.material3.pulltorefresh.PullToRefreshBox
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalResources
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.lifecycle.ViewModel
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.viewModelScope
import androidx.lifecycle.viewmodel.compose.viewModel
import com.bike4mind.app.AppGraph
import com.bike4mind.app.R
import com.bike4mind.app.capture.PickedFile
import com.bike4mind.app.media.MediaImageLoader
import com.bike4mind.kit.media.LineageController
import com.bike4mind.kit.media.MediaDetailController
import com.bike4mind.kit.media.MediaError
import com.bike4mind.kit.media.MediaExportController
import com.bike4mind.kit.media.MediaGalleryState
import com.bike4mind.kit.media.MediaItem
import com.bike4mind.kit.media.MediaKind
import com.bike4mind.kit.studio.GenerationKind
import com.bike4mind.kit.studio.PhotoUploadException
import com.bike4mind.kit.studio.RegionEditController
import com.bike4mind.kit.studio.SceneComposerController
import com.bike4mind.kit.studio.SceneDraft
import com.bike4mind.kit.studio.StudioInput
import com.bike4mind.kit.studio.StudioSeed
import com.bike4mind.kit.studio.TrackedGeneration
import com.bike4mind.kit.studio.VideoInputRole
import java.time.Instant
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.launch

class MediaGalleryViewModel(private val graph: AppGraph) : ViewModel() {
    val controller = graph.mediaGallery(viewModelScope).also { it.load() }

    init {
        // The newest image feeds the latest-creation widget; only lists that hold every image can say which it is.
        viewModelScope.launch {
            controller.state.collect { state ->
                if (state.kind == null || state.kind == MediaKind.IMAGE) {
                    state.items.firstOrNull { it.kind == MediaKind.IMAGE }?.let(graph::publishLatestImage)
                }
            }
        }
    }

    /** The create bar; what it starts is followed by [generations], which outlives this screen. */
    val create = graph.studioCreate(viewModelScope).also { it.loadModels() }
    val generations = graph.generations.also { it.resume() }

    /** True while a photo uploads for "Start from a photo". */
    val photoUploading = MutableStateFlow(false)

    /** One-shot problem with a photo, shown once and cleared by the screen. */
    val photoProblem = MutableStateFlow<Int?>(null)

    /** Uploads [picked] and starts a video from it: the photo becomes the start frame. */
    fun usePhoto(picked: PickedFile) {
        viewModelScope.launch {
            photoUploading.value = true
            try {
                val item = graph.photos.upload(picked.file, picked.name, picked.mimeType)
                create.apply(StudioSeed(GenerationKind.VIDEO, "", listOf(StudioInput(VideoInputRole.FIRST_FRAME, item))))
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (failed: PhotoUploadException) {
                photoProblem.value = photoProblem(failed.failure)
            } finally {
                photoUploading.value = false
                picked.file.delete()
            }
        }
    }

    /** "Turn into..." from an open file: hands the seed to the create bar and returns to it. */
    fun turnInto(seed: StudioSeed) {
        create.apply(seed)
        closeAll()
    }

    /** The generation whose last cancel was refused; the error shows only while that one is still running. */
    val cancelFailedId = MutableStateFlow<String?>(null)

    fun cancel(generation: TrackedGeneration) {
        viewModelScope.launch {
            cancelFailedId.value = try {
                generations.cancel(generation.id)
                null
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (refused: Exception) {
                generation.id
            }
        }
    }

    /**
     * A finished generation opens like a gallery file: the gallery's own entry when the refresh has it (the job's
     * URL names the storage key, not the file), else one built from the job. A lapsed URL is re-signed by the detail.
     */
    fun openResult(generation: TrackedGeneration) {
        val fileId = generation.resultFileId ?: return
        val url = generation.resultUrl ?: return
        controller.state.value.items.firstOrNull { it.id == fileId }?.let {
            open(it)
            return
        }
        open(
            MediaItem(
                id = fileId,
                kind = generation.handle.kind.mediaKind,
                fileName = url.substringBefore('?').substringAfterLast('/'),
                mimeType = "",
                createdAt = Instant.ofEpochMilli(generation.handle.startedAt),
                url = url,
                prompt = generation.handle.prompt,
            ),
        )
    }

    /**
     * The files open full screen, the last on top: a lineage chip opens another file over the current one, and back
     * returns to it. Here rather than in the composition so it survives rotation; each open gets fresh controllers,
     * cancelled on close, so a reopened file checks its URL again and never reopens on an old error.
     */
    val openDetail = MutableStateFlow<List<MediaDetailSession>>(emptyList())

    /** From the grid: replaces anything open. */
    fun open(item: MediaItem) {
        closeAll()
        push(item)
    }

    /** From a lineage chip: opens over the current file. */
    fun push(item: MediaItem) {
        val job = SupervisorJob(viewModelScope.coroutineContext[Job])
        val scope = CoroutineScope(viewModelScope.coroutineContext + job)
        val session = MediaDetailSession(
            detail = graph.mediaDetail(item, scope).also { it.prepare() },
            export = graph.mediaExport(scope),
            lineage = graph.lineage(item.id, scope).also { it.load() },
            job = job,
        )
        openDetail.value = openDetail.value + session
    }

    /** Back from the file on top. */
    fun close() {
        val top = openDetail.value.lastOrNull() ?: return
        top.job.cancel()
        openDetail.value = openDetail.value.dropLast(1)
    }

    private fun closeAll() {
        openDetail.value.forEach { it.job.cancel() }
        openDetail.value = emptyList()
    }

    /** The region edit open over the files, if any; [imageUrl] is the one the detail already loaded. */
    val regionEdit = MutableStateFlow<RegionEditSession?>(null)

    fun editRegions(item: MediaItem, imageUrl: String) {
        closeRegionEdit()
        val job = SupervisorJob(viewModelScope.coroutineContext[Job])
        val scope = CoroutineScope(viewModelScope.coroutineContext + job)
        regionEdit.value = RegionEditSession(graph.regionEdit(item, scope), imageUrl, job)
    }

    fun closeRegionEdit() {
        regionEdit.value?.job?.cancel()
        regionEdit.value = null
    }

    /** The edit started: back to the grid, where its tile shows the progress. */
    fun regionEditStarted() {
        closeRegionEdit()
        closeAll()
    }

    /** The Scene being composed over the files, if any. */
    val scene = MutableStateFlow<SceneSession?>(null)

    fun composeScene(item: MediaItem) {
        val draft = SceneDraft.startingFrom(item) ?: return
        closeScene()
        val job = SupervisorJob(viewModelScope.coroutineContext[Job])
        val scope = CoroutineScope(viewModelScope.coroutineContext + job)
        scene.value = SceneSession(graph.sceneComposer(draft, scope).also { it.load() }, job)
    }

    fun closeScene() {
        scene.value?.job?.cancel()
        scene.value = null
    }

    /** The Scene started: back to the grid, where its tile shows the progress. */
    fun sceneStarted() {
        closeScene()
        closeAll()
    }
}

class RegionEditSession(val controller: RegionEditController, val imageUrl: String, val job: Job)

class SceneSession(val controller: SceneComposerController, val job: Job)

/** One open file's controllers, sharing [job]. */
class MediaDetailSession(
    val detail: MediaDetailController,
    val export: MediaExportController,
    val lineage: LineageController,
    val job: Job,
)

/**
 * The Studio gallery (code name: media): a grid of the user's generated images, video and audio, filterable by
 * kind, newest first, drawn stale-first from the last page seen, with the create bar at the bottom and what is being
 * made above the grid. Twin of apps/ios Features/Media/MediaGalleryView.swift and Features/Studio.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun MediaGalleryScreen(graph: AppGraph, onBack: () -> Unit) {
    // Scoped by AppRoot's ScreenScope: a sign-out clears it with everything else the account saw.
    val model = viewModel { MediaGalleryViewModel(graph) }
    val controller = model.controller
    val state by controller.state.collectAsStateWithLifecycle()
    val openDetail by model.openDetail.collectAsStateWithLifecycle()
    val regionEdit by model.regionEdit.collectAsStateWithLifecycle()
    val scene by model.scene.collectAsStateWithLifecycle()
    val create by model.create.state.collectAsStateWithLifecycle()
    val generations by model.generations.generations.collectAsStateWithLifecycle()
    val succeeded by model.generations.succeededCount.collectAsStateWithLifecycle()
    val cancelFailedId by model.cancelFailedId.collectAsStateWithLifecycle()
    val cancelFailed = generations.any { it.id == cancelFailedId && !it.phase.isTerminal }
    var showsSettings by rememberSaveable { mutableStateOf(false) }
    val photoUploading by model.photoUploading.collectAsStateWithLifecycle()
    val photoProblem by model.photoProblem.collectAsStateWithLifecycle()
    val snackbar = remember { SnackbarHostState() }
    val resources = LocalResources.current
    LaunchedEffect(photoProblem) {
        val problem = photoProblem ?: return@LaunchedEffect
        model.photoProblem.value = null
        snackbar.showSnackbar(resources.getString(problem))
    }
    // Something new landed: show it. Saved so a rotation does not refresh again.
    var seenSucceeded by rememberSaveable { mutableIntStateOf(succeeded) }
    LaunchedEffect(succeeded) {
        if (succeeded != seenSucceeded) {
            seenSucceeded = succeeded
            controller.refresh()
        }
    }
    // Hoisted above the detail branch so closing a file returns to the same scroll position.
    val gridState = rememberLazyGridState()

    regionEdit?.let { edit ->
        BackHandler(onBack = model::closeRegionEdit)
        key(edit) {
            RegionEditScreen(
                graph = graph,
                controller = edit.controller,
                imageUrl = edit.imageUrl,
                onClose = model::closeRegionEdit,
                onStarted = model::regionEditStarted,
            )
        }
        return
    }

    scene?.let { composing ->
        BackHandler(onBack = model::closeScene)
        key(composing) {
            SceneComposerScreen(
                graph = graph,
                controller = composing.controller,
                onClose = model::closeScene,
                onStarted = model::sceneStarted,
            )
        }
        return
    }

    openDetail.lastOrNull()?.let { session ->
        BackHandler(onBack = model::close)
        // Keyed so a file opened over another starts with fresh screen state.
        key(session) {
            MediaDetailScreen(
                graph = graph,
                session = session,
                onBack = model::close,
                onOpen = model::push,
                onEditRegions = { url -> model.editRegions(session.detail.state.value.item, url) },
                onScene = model::composeScene,
                turnInto = { item ->
                    TurnIntoMenu(
                        item = item,
                        current = create.inputs,
                        images = state.items,
                        onSeed = model::turnInto,
                        thumbnail = graph.mediaImages::thumbnail,
                    )
                },
            )
        }
        return
    }

    Scaffold(
        topBar = {
            TopAppBar(
                title = { TopBarTitle(stringResource(R.string.media_title)) },
                navigationIcon = { TopBarBackButton(onClick = onBack, modifier = Modifier.testTag("media-back-btn")) },
            )
        },
        bottomBar = {
            StudioCreateBar(
                state = create,
                onKind = model.create::selectKind,
                onModel = model.create::selectModel,
                onPrompt = model.create::setPrompt,
                onSubmit = model.create::submit,
                onSettings = { showsSettings = true },
                onRemoveInput = model.create::removeInput,
                photo = {
                    StudioPhotoButton(
                        busy = photoUploading,
                        onPicked = model::usePhoto,
                        onProblem = { model.photoProblem.value = R.string.studio_photo_read_failed },
                    )
                },
                inputThumbnail = graph.mediaImages::thumbnail,
            )
        },
        snackbarHost = { SnackbarHost(snackbar) },
    ) { padding ->
        if (showsSettings) {
            StudioSettingsSheet(create, onSet = model.create::setParam, onReset = model.create::resetParams, onDismiss = { showsSettings = false })
        }
        Column(modifier = Modifier.fillMaxSize().padding(padding)) {
            KindFilter(selected = state.kind, onSelect = controller::select)
            if (generations.isNotEmpty()) {
                GenerationTiles(
                    generations = generations,
                    onOpen = model::openResult,
                    onUseSettings = model.create::useSettings,
                    onCancel = model::cancel,
                    onDismiss = { model.generations.dismiss(it.id) },
                    cancelFailed = cancelFailed,
                    thumbnail = { generation -> resultThumbnail(graph.mediaImages, generation) },
                )
            }
            Box(modifier = Modifier.fillMaxSize()) {
                when {
                    state.items.isEmpty() && (state.loading || state.loadingMore) -> Centered(tag = "media-loading") {
                        Column(horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(Spacing.m)) {
                            CircularProgressIndicator()
                            Text(stringResource(R.string.media_loading))
                        }
                    }
                    state.items.isEmpty() && state.error != null -> {
                        val error = state.error
                        Notice(
                            title = stringResource(R.string.media_load_failed),
                            body = error?.let { errorMessage(it) },
                            tag = "media-error",
                            liveRegion = LiveRegionMode.Assertive,
                            action = if (error?.isRetryable == true) stringResource(R.string.action_try_again) to controller::refresh else null,
                            actionTag = "media-retry-btn",
                        )
                    }
                    state.items.isEmpty() -> Notice(
                        title = stringResource(R.string.media_empty_title),
                        body = emptyMessage(state.kind),
                        tag = "media-empty",
                        action = stringResource(R.string.action_refresh) to controller::refresh,
                        actionTag = "media-empty-refresh-btn",
                    )
                    else -> PullToRefreshBox(
                        isRefreshing = state.refreshing,
                        onRefresh = rememberRefreshHaptic(state.refreshing, state.error != null, controller::refresh),
                        modifier = Modifier.fillMaxSize(),
                    ) {
                        Grid(state, gridState, graph.mediaImages, onOpen = model::open, onRetry = controller::refresh, onLoadMore = controller::loadMore, onNear = controller::loadMoreIfNeeded)
                    }
                }
            }
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun KindFilter(selected: MediaKind?, onSelect: (MediaKind?) -> Unit) {
    val options = listOf<MediaKind?>(null) + MediaKind.entries
    SingleChoiceSegmentedButtonRow(modifier = Modifier.fillMaxWidth().padding(horizontal = Spacing.m, vertical = Spacing.s).testTag("media-filter")) {
        options.forEachIndexed { index, kind ->
            SegmentedButton(
                selected = kind == selected,
                onClick = { onSelect(kind) },
                shape = SegmentedButtonDefaults.itemShape(index, options.size),
                modifier = Modifier.testTag("media-filter-${kind?.wire ?: "all"}"),
            ) { Text(filterLabel(kind), maxLines = 1) }
        }
    }
}

@Composable
private fun Grid(
    state: MediaGalleryState,
    gridState: LazyGridState,
    images: MediaImageLoader,
    onOpen: (MediaItem) -> Unit,
    onRetry: () -> Unit,
    onLoadMore: () -> Unit,
    onNear: (Int) -> Unit,
) {
    LazyVerticalGrid(
        columns = GridCells.Adaptive(TILE_MIN_SIZE),
        state = gridState,
        horizontalArrangement = Arrangement.spacedBy(TILE_GAP),
        verticalArrangement = Arrangement.spacedBy(TILE_GAP),
        modifier = Modifier.fillMaxSize().testTag("media-grid"),
    ) {
        state.error?.let { error ->
            item(span = { GridItemSpan(maxLineSpan) }) {
                InlineError(errorMessage(error), onRetry, tag = "media-refresh-error")
            }
        }
        itemsIndexed(state.items, key = { _, item -> item.id }) { index, item ->
            LaunchedEffect(item.id) { onNear(index) }
            Tile(item, images, onOpen)
        }
        item(span = { GridItemSpan(maxLineSpan) }) {
            when {
                state.loadingMore -> Box(modifier = Modifier.fillMaxWidth().padding(Spacing.m), contentAlignment = Alignment.Center) {
                    CircularProgressIndicator(modifier = Modifier.testTag("media-loading-more"))
                }
                else -> state.loadMoreError?.let { InlineError(errorMessage(it), onLoadMore, tag = "media-load-more-error") }
            }
        }
    }
}

@Composable
private fun Tile(item: MediaItem, images: MediaImageLoader, onOpen: (MediaItem) -> Unit) {
    val kindName = kindName(item.kind)
    val description = stringResource(R.string.media_tile_description, kindName, item.displayTitle ?: kindName)
    Box(
        modifier = Modifier
            .aspectRatio(1f)
            .background(MaterialTheme.colorScheme.surfaceVariant)
            .clickable(role = Role.Button, onClickLabel = stringResource(R.string.media_open)) { onOpen(item) }
            .semantics { contentDescription = description }
            .testTag("media-cell-${item.id}"),
        contentAlignment = Alignment.Center,
    ) {
        if (item.kind == MediaKind.IMAGE) {
            // Keyed on the URL too, so a tile that failed on a lapsed URL tries again once a refresh re-signs it.
            val thumbnail by produceState<Bitmap?>(null, item.id, item.url) { value = images.thumbnail(item) }
            val bitmap = thumbnail
            if (bitmap != null) {
                Image(bitmap.asImageBitmap(), contentDescription = null, contentScale = ContentScale.Crop, modifier = Modifier.fillMaxSize())
            }
        } else {
            Text(kindName, style = MaterialTheme.typography.labelLarge, color = MaterialTheme.colorScheme.onSurfaceVariant)
        }
    }
}

@Composable
private fun InlineError(message: String, onRetry: () -> Unit, tag: String) {
    Row(
        modifier = Modifier.fillMaxWidth().padding(horizontal = Spacing.m, vertical = Spacing.s).testTag(tag),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(Spacing.s),
    ) {
        Text(message, color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodyMedium, modifier = Modifier.weight(1f))
        TextButton(onClick = onRetry) { Text(stringResource(R.string.action_try_again)) }
    }
}

@Composable
private fun filterLabel(kind: MediaKind?): String = when (kind) {
    null -> stringResource(R.string.media_filter_all)
    MediaKind.IMAGE -> stringResource(R.string.media_filter_images)
    MediaKind.VIDEO -> stringResource(R.string.media_filter_video)
    MediaKind.AUDIO -> stringResource(R.string.media_filter_audio)
}

@Composable
internal fun kindName(kind: MediaKind): String = when (kind) {
    MediaKind.IMAGE -> stringResource(R.string.media_kind_image)
    MediaKind.VIDEO -> stringResource(R.string.media_kind_video)
    MediaKind.AUDIO -> stringResource(R.string.media_kind_audio)
}

@Composable
private fun emptyMessage(kind: MediaKind?): String = when (kind) {
    null -> stringResource(R.string.media_empty_all)
    MediaKind.IMAGE -> stringResource(R.string.media_empty_images)
    MediaKind.VIDEO -> stringResource(R.string.media_empty_video)
    MediaKind.AUDIO -> stringResource(R.string.media_empty_audio)
}

@Composable
internal fun errorMessage(error: MediaError): String = when (error) {
    MediaError.Offline -> stringResource(R.string.media_error_offline)
    MediaError.NotFound -> stringResource(R.string.media_error_not_found)
    MediaError.RateLimited -> stringResource(R.string.media_error_rate_limited)
    MediaError.Unreadable -> stringResource(R.string.media_error_unreadable)
    MediaError.Unplayable -> stringResource(R.string.media_error_unplayable)
    is MediaError.Server -> stringResource(R.string.media_error_server, error.status)
}

// iOS lays tiles out adaptively from a 110pt minimum with hairline gaps; these are the nearest spacing steps.
private val TILE_MIN_SIZE = Spacing.xxl * 2 + Spacing.m
private val TILE_GAP = Spacing.xs / 2

/** A finished image's preview, loaded like a gallery tile; null for anything else. */
private suspend fun resultThumbnail(images: MediaImageLoader, generation: TrackedGeneration): Bitmap? {
    val url = generation.resultUrl ?: return null
    val item = MediaItem(
        id = generation.resultFileId ?: generation.id,
        kind = generation.handle.kind.mediaKind,
        fileName = "",
        mimeType = "",
        createdAt = Instant.ofEpochMilli(generation.handle.startedAt),
        url = url,
    )
    return images.thumbnail(item)
}

