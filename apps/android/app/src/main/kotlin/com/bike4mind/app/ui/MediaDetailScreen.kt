package com.bike4mind.app.ui

import android.content.res.Configuration
import android.content.ActivityNotFoundException
import android.graphics.Bitmap
import android.net.Uri
import android.widget.MediaController
import android.widget.VideoView
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.compose.foundation.Image
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.gestures.rememberTransformableState
import androidx.compose.foundation.gestures.transformable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.items
import androidx.compose.material3.AssistChip
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Scaffold
import androidx.compose.material3.SnackbarHost
import androidx.compose.material3.SnackbarHostState
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TopAppBar
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.tooling.preview.Preview
import androidx.compose.ui.viewinterop.AndroidView
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.bike4mind.app.AppGraph
import com.bike4mind.app.R
import com.bike4mind.app.media.CreateExportDocument
import com.bike4mind.app.media.copy
import com.bike4mind.app.media.shareIntent
import com.bike4mind.kit.media.FileLineage
import com.bike4mind.kit.media.LineageEdge
import com.bike4mind.kit.media.LineageLink
import com.bike4mind.kit.media.LineageNode
import com.bike4mind.kit.media.LineageRole
import com.bike4mind.kit.media.LineageState
import com.bike4mind.kit.media.MediaDestination
import com.bike4mind.kit.media.MediaDetailState
import com.bike4mind.kit.media.MediaError
import com.bike4mind.kit.media.MediaExportController
import com.bike4mind.kit.media.MediaExportError
import com.bike4mind.kit.media.MediaExportState
import com.bike4mind.kit.media.MediaItem
import com.bike4mind.kit.media.MediaKind
import java.io.IOException
import java.time.Instant
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch

/**
 * One generated file full screen: a zoomable image, or a video/audio player, with Share and Save in the top bar and
 * the files it was made from and into below. Storage URLs are short-lived, so the controller refetches the detail
 * when one lapses or fails to load. Twin of apps/ios Features/Media/MediaDetailView.swift.
 *
 * Owns the session's controllers and the export hand-off to the share sheet or folder picker; [MediaDetailScreen]
 * draws the file.
 */
@Composable
fun MediaDetailRoute(
    graph: AppGraph,
    session: MediaDetailSession,
    onBack: () -> Unit,
    onOpen: (MediaItem) -> Unit,
    modifier: Modifier = Modifier,
    onEditRegions: ((imageUrl: String) -> Unit)? = null,
    /** Starts a Scene from the shown video or track; absent elsewhere, which hides it. */
    onScene: ((MediaItem) -> Unit)? = null,
    /** Studio's "Turn into..." for the shown item; absent elsewhere, which hides it. */
    turnInto: (@Composable (MediaItem) -> Unit)? = null,
) {
    val controller = session.detail
    val state by controller.state.collectAsStateWithLifecycle()
    val export by session.export.state.collectAsStateWithLifecycle()
    val lineage by session.lineage.state.collectAsStateWithLifecycle()
    val snackbar = remember { SnackbarHostState() }

    ExportHandOff(export, session.export, snackbar)

    MediaDetailScreen(
        state = state,
        export = export,
        lineage = lineage,
        galleryAvailable = graph.mediaGallerySaver.isAvailable,
        onBack = onBack,
        onOpen = onOpen,
        onExport = { session.export.start(it, state.item) },
        onRetryExport = {
            session.export.reset()
            session.export.start(it, state.item)
        },
        onDismissExport = session.export::reset,
        onRetry = controller::retry,
        onPlaybackSucceeded = controller::playbackSucceeded,
        onPlaybackFailed = controller::playbackFailed,
        fullImage = graph.mediaImages::full,
        modifier = modifier,
        onEditRegions = onEditRegions,
        onScene = onScene,
        turnInto = turnInto,
        snackbarHostState = snackbar,
    )
}

/**
 * The file, its export progress and its lineage chips. Stateless: [MediaDetailRoute] supplies the state and handles
 * every callback. [fullImage] loads an image at full size and throws an IOException when it can't; the playback
 * callbacks report whether the loaded URL actually worked, so the route can refetch a lapsed one.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun MediaDetailScreen(
    state: MediaDetailState,
    export: MediaExportState,
    lineage: LineageState,
    galleryAvailable: Boolean,
    onBack: () -> Unit,
    onOpen: (MediaItem) -> Unit,
    onExport: (MediaDestination) -> Unit,
    onRetryExport: (MediaDestination) -> Unit,
    onDismissExport: () -> Unit,
    onRetry: () -> Unit,
    onPlaybackSucceeded: () -> Unit,
    onPlaybackFailed: () -> Unit,
    fullImage: suspend (String) -> Bitmap,
    modifier: Modifier = Modifier,
    onEditRegions: ((imageUrl: String) -> Unit)? = null,
    onScene: ((MediaItem) -> Unit)? = null,
    turnInto: (@Composable (MediaItem) -> Unit)? = null,
    snackbarHostState: SnackbarHostState = remember { SnackbarHostState() },
) {
    val shown = state.item

    Scaffold(
        modifier = modifier,
        topBar = {
            TopAppBar(
                title = { TopBarTitle(shown.displayTitle ?: kindName(shown.kind)) },
                navigationIcon = { TopBarBackButton(onClick = onBack, modifier = Modifier.testTag("media-detail-back-btn")) },
                actions = {
                    turnInto?.invoke(shown)
                    val editable = state.playableUrl?.takeIf { shown.kind == MediaKind.IMAGE && !state.refreshing && state.error == null }
                    if (onEditRegions != null && editable != null) {
                        TopBarIconButton(
                            icon = R.drawable.ic_edit,
                            label = stringResource(R.string.region_edit_title),
                            onClick = { onEditRegions(editable) },
                            enabled = export !is MediaExportState.Preparing,
                            modifier = Modifier.testTag("media-detail-edit-btn"),
                        )
                    }
                    if (onScene != null && shown.kind != MediaKind.IMAGE) {
                        val video = shown.kind == MediaKind.VIDEO
                        TopBarIconButton(
                            icon = if (video) R.drawable.ic_music_note else R.drawable.ic_movie,
                            label = stringResource(if (video) R.string.scene_add_music else R.string.scene_put_on_video),
                            onClick = { onScene(shown) },
                            enabled = export !is MediaExportState.Preparing,
                            modifier = Modifier.testTag("media-detail-scene-btn"),
                        )
                    }
                    ExportActions(
                        enabled = export !is MediaExportState.Preparing,
                        galleryAvailable = galleryAvailable,
                        onStart = onExport,
                    )
                },
            )
        },
        snackbarHost = { SnackbarHost(snackbarHostState) },
    ) { padding ->
        Column(modifier = Modifier.fillMaxSize().padding(padding)) {
            ExportStatus(export, onRetry = onRetryExport, onDismiss = onDismissExport)
            Box(modifier = Modifier.weight(1f).fillMaxWidth().testTag("media-detail"), contentAlignment = Alignment.Center) {
                val url = state.playableUrl
                val error = state.error
                when {
                    state.refreshing -> CircularProgressIndicator(modifier = Modifier.testTag("media-detail-loading"))
                    error != null -> Notice(
                        title = stringResource(R.string.media_open_failed),
                        body = errorMessage(error),
                        tag = "media-detail-error",
                        liveRegion = LiveRegionMode.Assertive,
                        action = stringResource(R.string.action_try_again) to onRetry,
                        actionTag = "media-detail-retry-btn",
                    )
                    url == null -> Notice(
                        title = stringResource(R.string.media_processing_title),
                        body = stringResource(R.string.media_processing_body),
                        tag = "media-detail-processing",
                    )
                    // Keyed on the URL: a refetched one starts a fresh loader or player.
                    else -> key(url) {
                        when (shown.kind) {
                            MediaKind.IMAGE -> ZoomableImage(url, fullImage, onLoaded = onPlaybackSucceeded, onFailed = onPlaybackFailed)
                            MediaKind.VIDEO, MediaKind.AUDIO -> Player(url, onReady = onPlaybackSucceeded, onFailed = onPlaybackFailed)
                        }
                    }
                }
            }
            (lineage as? LineageState.Loaded)?.lineage?.takeUnless { it.isEmpty }?.let {
                // Opening another file while this one exports would leave the export unwatched, so it waits.
                LineageChips(
                    lineage = it,
                    onOpen = onOpen,
                    modifier = Modifier.fillMaxWidth().padding(horizontal = Spacing.m, vertical = Spacing.s),
                    enabled = export !is MediaExportState.Preparing,
                )
            }
        }
    }
}

@Composable
private fun ExportActions(enabled: Boolean, galleryAvailable: Boolean, onStart: (MediaDestination) -> Unit) {
    var saveMenu by remember { mutableStateOf(false) }
    TopBarIconButton(
        icon = R.drawable.ic_share,
        label = stringResource(R.string.media_export_share),
        onClick = { onStart(MediaDestination.SHARE) },
        enabled = enabled,
        modifier = Modifier.testTag("media-detail-share-btn"),
    )
    Box {
        TopBarIconButton(
            icon = R.drawable.ic_download,
            label = stringResource(R.string.media_export_save),
            onClick = { saveMenu = true },
            enabled = enabled,
            modifier = Modifier.testTag("media-detail-save-btn"),
        )
        DropdownMenu(expanded = saveMenu, onDismissRequest = { saveMenu = false }) {
            if (galleryAvailable) {
                DropdownMenuItem(
                    text = { Text(stringResource(R.string.media_export_save_gallery)) },
                    onClick = { saveMenu = false; onStart(MediaDestination.GALLERY) },
                    modifier = Modifier.testTag("media-detail-save-gallery-btn"),
                )
            }
            DropdownMenuItem(
                text = { Text(stringResource(R.string.media_export_save_folder)) },
                onClick = { saveMenu = false; onStart(MediaDestination.FOLDER) },
                modifier = Modifier.testTag("media-detail-save-folder-btn"),
            )
        }
    }
}

/**
 * Hands a prepared file to the share sheet or the folder picker, and confirms a finished save. The picker is
 * launched once per prepared file (saved across rotation), so returning to the screen never reopens it.
 */
@Composable
private fun ExportHandOff(state: MediaExportState, controller: MediaExportController, snackbar: SnackbarHostState) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val shareTitle = stringResource(R.string.media_export_share)
    val savedGallery = stringResource(R.string.media_export_saved_gallery)
    val savedFolder = stringResource(R.string.media_export_saved_folder)
    var pickerOpenedFor by rememberSaveable { mutableStateOf<String?>(null) }
    val picker = rememberLauncherForActivityResult(CreateExportDocument()) { target ->
        if (target == null) controller.reset() else controller.copyTo { copy(it, context, target) }
    }
    LaunchedEffect(state) {
        when (state) {
            is MediaExportState.Ready -> when (state.destination) {
                MediaDestination.SHARE -> {
                    controller.reset()
                    try {
                        context.startActivity(shareIntent(context, state.file, shareTitle))
                    } catch (_: ActivityNotFoundException) {
                        // Nothing can receive it; the chooser normally says so itself.
                    }
                }
                MediaDestination.FOLDER -> if (pickerOpenedFor != state.file.file.path) {
                    pickerOpenedFor = state.file.file.path
                    picker.launch(state.file)
                }
                MediaDestination.GALLERY -> Unit
            }
            is MediaExportState.Finished -> {
                controller.reset()
                scope.launch { snackbar.showSnackbar(if (state.destination == MediaDestination.GALLERY) savedGallery else savedFolder) }
            }
            else -> Unit
        }
    }
}

/** Progress while a file is prepared, and a failure in place with Try again where it can help. */
@Composable
private fun ExportStatus(state: MediaExportState, onRetry: (MediaDestination) -> Unit, onDismiss: () -> Unit) {
    when (state) {
        is MediaExportState.Preparing -> Column(modifier = Modifier.fillMaxWidth().testTag("media-export-preparing")) {
            LinearProgressIndicator(modifier = Modifier.fillMaxWidth())
            Text(stringResource(R.string.media_export_preparing), style = MaterialTheme.typography.labelMedium, modifier = Modifier.padding(horizontal = Spacing.m, vertical = Spacing.xs))
        }
        is MediaExportState.Failed -> Row(
            modifier = Modifier.fillMaxWidth().padding(horizontal = Spacing.m, vertical = Spacing.xs).testTag("media-export-error"),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Text(exportErrorMessage(state.error), color = MaterialTheme.colorScheme.error, modifier = Modifier.weight(1f))
            if (state.error.isRetryable) {
                TextButton(onClick = { onRetry(state.destination) }, modifier = Modifier.testTag("media-export-retry-btn")) { Text(stringResource(R.string.action_try_again)) }
            }
            TextButton(onClick = onDismiss, modifier = Modifier.testTag("media-export-dismiss-btn")) { Text(stringResource(R.string.media_export_dismiss)) }
        }
        else -> Unit
    }
}

@Composable
private fun exportErrorMessage(error: MediaExportError): String = when (error) {
    MediaExportError.NotAvailable -> stringResource(R.string.media_export_not_available)
    MediaExportError.NoSpace -> stringResource(R.string.media_export_no_space)
    MediaExportError.WriteFailed -> stringResource(R.string.media_export_write_failed)
    is MediaExportError.Load -> errorMessage(error.error)
}

/** "Made from" and "Made into" rows; a chip opens that file, except a private or non-media one. */
@Composable
private fun LineageChips(
    lineage: FileLineage,
    onOpen: (MediaItem) -> Unit,
    modifier: Modifier = Modifier,
    enabled: Boolean = true,
) {
    Column(modifier = modifier.testTag("lineage"), verticalArrangement = Arrangement.spacedBy(Spacing.xs)) {
        if (lineage.madeFrom.isNotEmpty()) {
            LineageRow(stringResource(R.string.lineage_made_from), lineage.madeFrom, onOpen, Modifier.testTag("lineage-made-from"), enabled)
        }
        if (lineage.madeInto.isNotEmpty()) {
            LineageRow(stringResource(R.string.lineage_made_into), lineage.madeInto, onOpen, Modifier.testTag("lineage-made-into"), enabled)
        }
    }
}

@Composable
private fun LineageRow(
    title: String,
    links: List<LineageLink>,
    onOpen: (MediaItem) -> Unit,
    modifier: Modifier = Modifier,
    enabled: Boolean = true,
) {
    Column(modifier = modifier) {
        Text(title, style = MaterialTheme.typography.labelMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
        LazyRow(horizontalArrangement = Arrangement.spacedBy(Spacing.s)) {
            // No key: every unknown role reads as OTHER, so role and id together can repeat.
            items(links) { link ->
                val item = link.node.mediaItem
                AssistChip(
                    onClick = { item?.let(onOpen) },
                    enabled = enabled && item != null,
                    label = { Text(chipLabel(link), maxLines = 1) },
                    modifier = Modifier.testTag("lineage-chip-${link.node.id}"),
                )
            }
        }
    }
}

@Composable
private fun chipLabel(link: LineageLink): String {
    if (link.node.redacted) return stringResource(R.string.lineage_private_file)
    val kind = link.node.kind?.let { kindName(it) } ?: stringResource(R.string.lineage_role_other_file)
    val role = roleName(link.role) ?: return kind
    return stringResource(R.string.lineage_chip, kind, role)
}

@Composable
private fun roleName(role: LineageRole): String? = when (role) {
    LineageRole.FIRST_FRAME -> stringResource(R.string.lineage_role_first_frame)
    LineageRole.LAST_FRAME -> stringResource(R.string.lineage_role_last_frame)
    LineageRole.REFERENCE -> stringResource(R.string.lineage_role_reference)
    LineageRole.STYLE -> stringResource(R.string.lineage_role_style)
    LineageRole.EXTEND_OF -> stringResource(R.string.lineage_role_extend_of)
    LineageRole.VARIATION_OF -> stringResource(R.string.lineage_role_variation_of)
    LineageRole.EDIT_SOURCE -> stringResource(R.string.lineage_role_edit_source)
    LineageRole.MASK -> stringResource(R.string.lineage_role_mask)
    LineageRole.SCENE_VIDEO -> stringResource(R.string.lineage_role_scene_video)
    LineageRole.SCENE_AUDIO -> stringResource(R.string.lineage_role_scene_audio)
    LineageRole.SCENE_COVER -> stringResource(R.string.lineage_role_scene_cover)
    // As on iOS: an unknown role is just the kind.
    LineageRole.OTHER -> null
}

@Composable
private fun ZoomableImage(url: String, fullImage: suspend (String) -> Bitmap, onLoaded: () -> Unit, onFailed: () -> Unit) {
    var bitmap by remember { mutableStateOf<Bitmap?>(null) }
    val loaded by rememberUpdatedState(onLoaded)
    val failed by rememberUpdatedState(onFailed)
    LaunchedEffect(url) {
        try {
            bitmap = fullImage(url)
            loaded()
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (failure: IOException) {
            failed()
        }
    }

    val image = bitmap
    if (image == null) {
        CircularProgressIndicator(modifier = Modifier.testTag("media-detail-loading"))
        return
    }
    var scale by remember { mutableFloatStateOf(1f) }
    var offset by remember { mutableStateOf(Offset.Zero) }
    val transform = rememberTransformableState { _, zoom, pan, _ ->
        scale = (scale * zoom).coerceIn(MIN_ZOOM, MAX_ZOOM)
        offset = if (scale == MIN_ZOOM) Offset.Zero else offset + pan
    }
    Image(
        bitmap = image.asImageBitmap(),
        contentDescription = null,
        contentScale = ContentScale.Fit,
        modifier = Modifier
            .fillMaxSize()
            .pointerInput(Unit) {
                // Double tap toggles between fit and a closer look, as the iOS viewer does.
                detectTapGestures(onDoubleTap = {
                    scale = if (scale > MIN_ZOOM) MIN_ZOOM else DOUBLE_TAP_ZOOM
                    offset = Offset.Zero
                })
            }
            .transformable(transform)
            .graphicsLayer(scaleX = scale, scaleY = scale, translationX = offset.x, translationY = offset.y)
            .testTag("media-detail-image"),
    )
}

/** The platform player with its own controls; audio plays through the same view with the controls pinned. */
@Composable
private fun Player(url: String, onReady: () -> Unit, onFailed: () -> Unit) {
    val ready by rememberUpdatedState(onReady)
    val failed by rememberUpdatedState(onFailed)
    AndroidView(
        modifier = Modifier.fillMaxSize().testTag("media-detail-player"),
        factory = { context ->
            VideoView(context).apply {
                val controls = MediaController(context)
                controls.setAnchorView(this)
                setMediaController(controls)
                setOnPreparedListener {
                    start()
                    controls.show(0)
                    // Prepared is not played: a codec the device lacks fails right after, so count it once playback runs.
                    postDelayed({ if (isPlaying && currentPosition > 0) ready() }, PLAYBACK_PROOF_MS)
                }
                setOnErrorListener { _, _, _ ->
                    failed()
                    true
                }
                setVideoURI(Uri.parse(url))
            }
        },
        onRelease = { it.stopPlayback() },
    )
}

private const val MIN_ZOOM = 1f
private const val PLAYBACK_PROOF_MS = 1_000L
private const val DOUBLE_TAP_ZOOM = 2.5f
private const val MAX_ZOOM = 5f

// Two edges with roles this build does not know, to the same parent: the case that once repeated a chip key.
@Preview(showBackground = true)
@Composable
private fun LineageChipsPreview() {
    val parent = LineageNode("img1", kind = MediaKind.IMAGE, fileName = "fox.png")
    val open = LineageNode("vid1", kind = MediaKind.VIDEO, fileName = "fox.mp4")
    val child = LineageNode("vid2", kind = MediaKind.VIDEO, fileName = "fox-longer.mp4")
    B4MTheme {
        LineageChips(
            lineage = FileLineage(
                fileId = "vid1",
                ancestors = listOf(open, parent, LineageNode("hidden", redacted = true)),
                children = listOf(child),
                edges = listOf(
                    LineageEdge("img1", "vid1", LineageRole.OTHER),
                    LineageEdge("img1", "vid1", LineageRole.OTHER),
                    LineageEdge("hidden", "vid1", LineageRole.STYLE),
                    LineageEdge("vid1", "vid2", LineageRole.EXTEND_OF),
                ),
            ),
            onOpen = {},
        )
    }
}

private val PREVIEW_IMAGE = MediaItem("img1", MediaKind.IMAGE, "Harbor at dawn.png", "image/png", Instant.EPOCH)
private val PREVIEW_LINEAGE = FileLineage(
    fileId = "img1",
    ancestors = listOf(LineageNode("img0", kind = MediaKind.IMAGE, fileName = "harbor.png")),
    children = listOf(LineageNode("vid1", kind = MediaKind.VIDEO, fileName = "harbor.mp4")),
    edges = listOf(
        LineageEdge("img0", "img1", LineageRole.EDIT_SOURCE),
        LineageEdge("img1", "vid1", LineageRole.FIRST_FRAME),
    ),
)

// No URL, so the file area shows a notice and no loader or player runs in the preview.
@Composable
private fun MediaDetailPreview(
    state: MediaDetailState = MediaDetailState(PREVIEW_IMAGE),
    export: MediaExportState = MediaExportState.Idle,
    lineage: LineageState = LineageState.Loaded(PREVIEW_LINEAGE),
) {
    B4MTheme {
        MediaDetailScreen(
            state = state,
            export = export,
            lineage = lineage,
            galleryAvailable = true,
            onBack = {},
            onOpen = {},
            onExport = {},
            onRetryExport = {},
            onDismissExport = {},
            onRetry = {},
            onPlaybackSucceeded = {},
            onPlaybackFailed = {},
            fullImage = { throw IOException("preview") },
            onEditRegions = {},
            onScene = {},
        )
    }
}

@Preview(name = "Processing", showBackground = true)
@Preview(name = "Processing, dark", showBackground = true, uiMode = Configuration.UI_MODE_NIGHT_YES)
@Composable
private fun MediaDetailProcessingPreview() {
    MediaDetailPreview()
}

@Preview(name = "Refreshing the link", showBackground = true)
@Composable
private fun MediaDetailRefreshingPreview() {
    MediaDetailPreview(state = MediaDetailState(PREVIEW_IMAGE, refreshing = true))
}

@Preview(name = "Open failed", showBackground = true)
@Preview(name = "Open failed, dark", showBackground = true, uiMode = Configuration.UI_MODE_NIGHT_YES)
@Composable
private fun MediaDetailFailedPreview() {
    MediaDetailPreview(state = MediaDetailState(PREVIEW_IMAGE, error = MediaError.Offline), lineage = LineageState.Failed)
}

@Preview(name = "Preparing an export", showBackground = true)
@Composable
private fun MediaDetailPreparingPreview() {
    MediaDetailPreview(export = MediaExportState.Preparing(MediaDestination.SHARE))
}

@Preview(name = "Export failed", showBackground = true)
@Composable
private fun MediaDetailExportFailedPreview() {
    MediaDetailPreview(export = MediaExportState.Failed(MediaDestination.FOLDER, MediaExportError.NoSpace))
}

@Preview(name = "Video", showBackground = true)
@Composable
private fun MediaDetailVideoPreview() {
    MediaDetailPreview(
        state = MediaDetailState(MediaItem("vid1", MediaKind.VIDEO, "Waves at dusk.mp4", "video/mp4", Instant.EPOCH)),
        lineage = LineageState.Loading,
    )
}
