package com.bike4mind.app.ui

import android.content.ActivityNotFoundException
import android.content.Context
import android.content.Intent
import android.content.res.Configuration
import android.graphics.Bitmap
import android.graphics.Color
import android.graphics.pdf.PdfRenderer
import android.os.ParcelFileDescriptor
import androidx.annotation.StringRes
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.gestures.detectTransformGestures
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Scaffold
import androidx.compose.material3.SnackbarHost
import androidx.compose.material3.SnackbarHostState
import androidx.compose.material3.Text
import androidx.compose.material3.TopAppBar
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.tooling.preview.Preview
import androidx.core.content.FileProvider
import com.bike4mind.app.AppGraph
import com.bike4mind.app.R
import com.bike4mind.app.lakes.LakeTempFiles
import com.bike4mind.app.media.ImageTooLargeException
import com.bike4mind.app.media.UnreadableImageException
import com.bike4mind.kit.lakes.LakeDownloadResult
import com.bike4mind.kit.lakes.LakeError
import com.bike4mind.kit.lakes.LakeFile
import com.bike4mind.kit.lakes.LakeFileKind
import com.bike4mind.kit.media.StorageHttpException
import java.io.File
import java.io.IOException
import kotlin.math.roundToInt
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext

internal sealed interface LakeViewerState {
    data object Loading : LakeViewerState
    data object StillProcessing : LakeViewerState
    /** [message] overrides the text for [error]; with neither, the PDF could not be drawn. */
    data class Failed(val error: LakeError?, val external: File? = null, @StringRes val message: Int? = null) : LakeViewerState
    data class Text(val text: String, val truncated: Boolean, val markdown: Boolean) : LakeViewerState
    data class Picture(val bitmap: Bitmap) : LakeViewerState
    data class Pdf(val file: File) : LakeViewerState
    data class External(val file: File) : LakeViewerState
}

/**
 * One lake file: markdown and text drawn in place, images zoomable, PDFs page by page, anything else handed to
 * another app. Bytes come from the presigned URL through [AppGraph.downloadLakeFile], never the authed client.
 * Owns the load, the temporary copies and the handoff; [LakeFileViewerScreen] draws the result.
 */
@Composable
fun LakeFileViewerRoute(graph: AppGraph, lakeId: String, file: LakeFile, onBack: () -> Unit, modifier: Modifier = Modifier) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val snackbar = remember { SnackbarHostState() }
    var attempt by remember { mutableIntStateOf(0) }
    var state by remember { mutableStateOf<LakeViewerState>(LakeViewerState.Loading) }
    val noApp = stringResource(R.string.lake_file_no_app)
    // Read at dispose, so a copy handed to another app is not deleted while that app may still be reading it.
    val handedOff = remember { mutableSetOf<File>() }
    val openExternally = { target: File ->
        handedOff += target
        if (!openInOtherApp(context, target, file.mimeType)) scope.launch { snackbar.showSnackbar(noApp) }
    }

    LaunchedEffect(attempt) {
        state = LakeViewerState.Loading
        state = loadLakeFile(graph, lakeId, file)
    }
    // A file only another app can show is handed off as soon as it lands; the notice keeps a button to do it again.
    val external = (state as? LakeViewerState.External)?.file
    LaunchedEffect(external) { external?.let(openExternally) }
    // A PDF copy exists only to be drawn here (or offered to another app when it cannot be); a file handed to
    // another app stays until the lakes close.
    val drawnCopy = (state as? LakeViewerState.Pdf)?.file ?: (state as? LakeViewerState.Failed)?.external
    DisposableEffect(drawnCopy) { onDispose { drawnCopy?.takeIf { it !in handedOff }?.delete() } }

    LakeFileViewerScreen(
        fileName = file.fileName,
        state = state,
        onBack = onBack,
        onRetry = { attempt++ },
        onOpenExternally = openExternally,
        onPdfUnreadable = { pdf -> state = LakeViewerState.Failed(null, external = pdf) },
        modifier = modifier,
        snackbarHostState = snackbar,
    )
}

/**
 * The file with its top bar, drawn from [state] alone. Internal because [LakeViewerState] is. [onPdfUnreadable]
 * gets the PDF copy that could not be drawn, so it can be offered to another app.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun LakeFileViewerScreen(
    fileName: String,
    state: LakeViewerState,
    onBack: () -> Unit,
    onRetry: () -> Unit,
    onOpenExternally: (File) -> Unit,
    onPdfUnreadable: (File) -> Unit,
    modifier: Modifier = Modifier,
    snackbarHostState: SnackbarHostState = remember { SnackbarHostState() },
) {
    Scaffold(
        modifier = modifier,
        topBar = {
            TopAppBar(
                title = { TopBarTitle(fileName) },
                navigationIcon = { TopBarBackButton(onClick = onBack, modifier = Modifier.testTag("lake-file-back-btn")) },
            )
        },
        snackbarHost = { SnackbarHost(snackbarHostState) },
    ) { padding ->
        Box(modifier = Modifier.padding(padding).fillMaxSize()) {
            when (state) {
                LakeViewerState.Loading -> Centered(tag = "lake-file-loading") { CircularProgressIndicator() }
                LakeViewerState.StillProcessing -> Notice(
                    title = stringResource(R.string.lake_file_processing_title),
                    body = stringResource(R.string.lake_file_processing_body),
                    tag = "lake-file-processing",
                    action = stringResource(R.string.action_try_again) to onRetry,
                    actionTag = "lake-file-retry-btn",
                )
                is LakeViewerState.Failed -> {
                    val error = state.error
                    val external = state.external
                    Notice(
                        title = stringResource(R.string.lake_file_open_failed),
                        body = when {
                            state.message != null -> stringResource(state.message)
                            error != null -> lakeErrorMessage(error)
                            else -> stringResource(R.string.lake_file_pdf_unreadable)
                        },
                        tag = "lake-file-error",
                        liveRegion = LiveRegionMode.Assertive,
                        action = when {
                            external != null -> stringResource(R.string.lake_file_open_externally) to { onOpenExternally(external) }
                            error?.isRetryable == true -> stringResource(R.string.action_try_again) to onRetry
                            else -> null
                        },
                        actionTag = "lake-file-error-btn",
                    )
                }
                is LakeViewerState.Text -> TextFile(state)
                is LakeViewerState.Picture -> ZoomableImage(state.bitmap, stringResource(R.string.lake_file_zoom_hint, fileName))
                is LakeViewerState.Pdf -> PdfPages(state.file, onUnreadable = { onPdfUnreadable(state.file) })
                is LakeViewerState.External -> Notice(
                    title = stringResource(R.string.lake_file_external_title),
                    body = stringResource(R.string.lake_file_external_body),
                    tag = "lake-file-external",
                    action = stringResource(R.string.lake_file_open_externally) to { onOpenExternally(state.file) },
                    actionTag = "lake-file-open-externally-btn",
                )
            }
        }
    }
}

/** Resolves a signed URL and fetches the bytes; storage refusing the URL (expired early, clock skew) gets one fresh URL. */
private suspend fun loadLakeFile(graph: AppGraph, lakeId: String, file: LakeFile): LakeViewerState {
    var refetched = false
    while (true) {
        val ready = try {
            graph.lakeDownloads.resolve(lakeId, file.id) as? LakeDownloadResult.Ready ?: return LakeViewerState.StillProcessing
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (failure: Exception) {
            return LakeViewerState.Failed(LakeError.from(failure))
        }
        try {
            return fetch(graph, ready, file.kind)
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (refused: StorageHttpException) {
            if (refused.status != 403 || refetched) return LakeViewerState.Failed(LakeError.Server(refused.status))
            graph.lakeDownloads.invalidate(lakeId, file.id)
            refetched = true
        } catch (unreadable: UnreadableImageException) {
            return LakeViewerState.Failed(null, message = R.string.lake_file_image_unreadable)
        } catch (tooLarge: ImageTooLargeException) {
            return LakeViewerState.Failed(null, message = R.string.lake_file_image_too_large)
        } catch (offline: IOException) {
            return LakeViewerState.Failed(LakeError.Offline)
        }
    }
}

private suspend fun fetch(graph: AppGraph, ready: LakeDownloadResult.Ready, kind: LakeFileKind): LakeViewerState {
    if (kind == LakeFileKind.IMAGE) return LakeViewerState.Picture(graph.mediaImages.full(ready.url))
    if (kind == LakeFileKind.MARKDOWN || kind == LakeFileKind.TEXT) {
        val (text, truncated) = graph.readLakeText(ready.url, LakeTempFiles.TEXT_LIMIT_BYTES)
        return LakeViewerState.Text(text, truncated, markdown = kind == LakeFileKind.MARKDOWN)
    }
    val target = withContext(Dispatchers.IO) { graph.lakeTempFiles.newFile(ready.file.id, ready.file.fileName) }
    try {
        graph.downloadLakeFile(ready.url, target)
    } catch (failure: Exception) {
        target.delete()
        throw failure
    }
    return when (kind) {
        LakeFileKind.PDF -> LakeViewerState.Pdf(target)
        else -> LakeViewerState.External(target)
    }
}

private fun openInOtherApp(context: Context, file: File, mimeType: String): Boolean {
    val uri = FileProvider.getUriForFile(context, "${context.packageName}.files", file)
    val view = Intent(Intent.ACTION_VIEW)
        .setDataAndType(uri, externalMimeType(mimeType))
        .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
    return try {
        context.startActivity(Intent.createChooser(view, null).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
        true
    } catch (missing: ActivityNotFoundException) {
        false
    }
}

/**
 * The type handed to other apps. A lake can be shared, so a type that would route a file to the package installer
 * or a browser is downgraded to one that only viewers claim.
 */
internal fun externalMimeType(mimeType: String): String {
    val type = mimeType.substringBefore(';').trim().lowercase()
    return when {
        type.isEmpty() || type == "application/vnd.android.package-archive" -> "application/octet-stream"
        type == "text/html" || type == "application/xhtml+xml" -> "text/plain"
        else -> type
    }
}

@Composable
private fun TextFile(state: LakeViewerState.Text) {
    Column(modifier = Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(Spacing.m).testTag("lake-file-text")) {
        if (state.truncated) {
            Text(
                stringResource(R.string.lake_file_truncated),
                style = MaterialTheme.typography.labelMedium,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                modifier = Modifier.padding(bottom = Spacing.s).testTag("lake-file-truncated"),
            )
        }
        if (state.markdown) {
            MarkdownReply(state.text)
        } else {
            SelectionContainer {
                Text(state.text, fontFamily = FontFamily.Monospace, style = MaterialTheme.typography.bodySmall, modifier = Modifier.horizontalScroll(rememberScrollState()))
            }
        }
    }
}

@Composable
private fun ZoomableImage(bitmap: Bitmap, description: String) {
    var scale by remember { mutableFloatStateOf(1f) }
    var offset by remember { mutableStateOf(Offset.Zero) }
    val image = remember(bitmap) { bitmap.asImageBitmap() }
    Image(
        bitmap = image,
        contentDescription = null,
        modifier = Modifier
            .fillMaxSize()
            .semantics { contentDescription = description }
            .pointerInput(Unit) {
                detectTapGestures(onDoubleTap = {
                    scale = 1f
                    offset = Offset.Zero
                })
            }
            .pointerInput(Unit) {
                detectTransformGestures { _, pan, zoom, _ ->
                    scale = (scale * zoom).coerceIn(1f, MAX_ZOOM)
                    offset = if (scale == 1f) Offset.Zero else offset + pan
                }
            }
            .graphicsLayer {
                scaleX = scale
                scaleY = scale
                translationX = offset.x
                translationY = offset.y
            }
            .testTag("lake-file-image"),
    )
}

/** An open PdfRenderer; it allows one open page at a time, so rendering and closing share [lock]. */
private class PdfDocument(file: File) {
    private val descriptor = ParcelFileDescriptor.open(file, ParcelFileDescriptor.MODE_READ_ONLY)
    private val renderer = try {
        PdfRenderer(descriptor)
    } catch (failure: Exception) {
        descriptor.close()
        throw failure
    }
    private val lock = Mutex()
    private var closed = false
    val pageCount = renderer.pageCount

    suspend fun render(index: Int, widthPx: Int): Bitmap? = lock.withLock {
        if (closed) return null
        withContext(Dispatchers.IO) {
            renderer.openPage(index).use { page ->
                val (width, height) = pageBitmapSize(page.width, page.height, widthPx)
                val bitmap = Bitmap.createBitmap(width, height, Bitmap.Config.ARGB_8888)
                bitmap.eraseColor(Color.WHITE)
                page.render(bitmap, null, null, PdfRenderer.Page.RENDER_MODE_FOR_DISPLAY)
                bitmap
            }
        }
    }

    suspend fun close() = lock.withLock {
        if (closed) return@withLock
        closed = true
        renderer.close()
        descriptor.close()
    }
}

@Composable
private fun PdfPages(file: File, onUnreadable: () -> Unit) {
    val document by produceState<PdfDocument?>(null, file) {
        var opened: PdfDocument? = null
        value = try {
            withContext(Dispatchers.IO) { PdfDocument(file).also { opened = it } }
        } catch (cancelled: CancellationException) {
            // Opened but never handed to DisposableEffect, so nothing else would close it.
            withContext(NonCancellable) { opened?.close() }
            throw cancelled
        } catch (failure: Exception) {
            // Corrupt or password-protected: offer another app instead.
            onUnreadable()
            null
        }
    }
    DisposableEffect(document) {
        val open = document
        // Closed off the composition, after any page still rendering, since onDispose cannot wait.
        onDispose { open?.let { CoroutineScope(Dispatchers.IO).launch { it.close() } } }
    }
    val opened = document ?: return Centered(tag = "lake-file-loading") { CircularProgressIndicator() }
    BoxWithConstraints(modifier = Modifier.fillMaxSize()) {
        val widthPx = with(LocalDensity.current) { maxWidth.roundToPx() }
        LazyColumn(
            modifier = Modifier.fillMaxSize().background(MaterialTheme.colorScheme.surfaceVariant).testTag("lake-file-pdf"),
            verticalArrangement = Arrangement.spacedBy(Spacing.s),
        ) {
            items(opened.pageCount) { index ->
                val description = stringResource(R.string.lake_file_page, index + 1, opened.pageCount)
                val bitmap by produceState<Bitmap?>(null, opened, index, widthPx) {
                    value = try {
                        opened.render(index, widthPx)
                    } catch (cancelled: CancellationException) {
                        throw cancelled
                    } catch (failure: Exception) {
                        onUnreadable()
                        null
                    }
                }
                val page = bitmap
                if (page == null) {
                    Box(modifier = Modifier.fillMaxWidth().aspectRatio(PAGE_ASPECT), contentAlignment = Alignment.Center) { CircularProgressIndicator() }
                } else {
                    Image(
                        bitmap = page.asImageBitmap(),
                        contentDescription = description,
                        modifier = Modifier.fillMaxWidth().aspectRatio((page.width.toFloat() / page.height).coerceIn(MIN_PAGE_ASPECT, MAX_PAGE_ASPECT)),
                    )
                }
            }
        }
    }
}

/**
 * Bitmap size for a [pageWidth] x [pageHeight] point page drawn [widthPx] wide, neither side over MAX_PAGE_PX, so
 * an extreme page size cannot exhaust the heap. Throws on a page with no area.
 */
internal fun pageBitmapSize(pageWidth: Int, pageHeight: Int, widthPx: Int): Pair<Int, Int> {
    require(pageWidth > 0 && pageHeight > 0) { "Page has no area" }
    val scale = minOf(widthPx.coerceAtLeast(1).toDouble() / pageWidth, MAX_PAGE_PX.toDouble() / pageWidth, MAX_PAGE_PX.toDouble() / pageHeight)
    return (pageWidth * scale).roundToInt().coerceIn(1, MAX_PAGE_PX) to (pageHeight * scale).roundToInt().coerceIn(1, MAX_PAGE_PX)
}

private const val MAX_ZOOM = 5f
private const val MAX_PAGE_PX = 2048
private const val PAGE_ASPECT = 0.77f
private const val MIN_PAGE_ASPECT = 0.05f
private const val MAX_PAGE_ASPECT = 20f

@Composable
private fun LakeFileViewerPreview(state: LakeViewerState, fileName: String = "Onboarding guide.md") {
    B4MTheme {
        LakeFileViewerScreen(fileName = fileName, state = state, onBack = {}, onRetry = {}, onOpenExternally = {}, onPdfUnreadable = {})
    }
}

@Preview(name = "Markdown", showBackground = true)
@Preview(name = "Markdown, dark", showBackground = true, uiMode = Configuration.UI_MODE_NIGHT_YES)
@Composable
private fun LakeFileMarkdownPreview() {
    LakeFileViewerPreview(
        LakeViewerState.Text("# Onboarding\n\nWelcome to the team. Start with **Product docs**, then:\n\n- Set up your laptop\n- Read the style guide", truncated = false, markdown = true),
    )
}

@Preview(name = "Plain text, truncated", showBackground = true)
@Composable
private fun LakeFileTextTruncatedPreview() {
    LakeFileViewerPreview(
        LakeViewerState.Text("2026-12-16 09:00 start\n2026-12-16 09:01 sync 42 files\n2026-12-16 09:02 done", truncated = true, markdown = false),
        fileName = "sync.log",
    )
}

@Preview(name = "Image", showBackground = true)
@Composable
private fun LakeFileImagePreview() {
    val bitmap = remember { Bitmap.createBitmap(PREVIEW_IMAGE_PX, PREVIEW_IMAGE_PX, Bitmap.Config.ARGB_8888).apply { eraseColor(Color.GRAY) } }
    LakeFileViewerPreview(LakeViewerState.Picture(bitmap), fileName = "Release photo.png")
}

@Preview(name = "Loading", showBackground = true)
@Preview(name = "Loading, dark", showBackground = true, uiMode = Configuration.UI_MODE_NIGHT_YES)
@Composable
private fun LakeFileLoadingPreview() {
    LakeFileViewerPreview(LakeViewerState.Loading)
}

@Preview(name = "Still processing", showBackground = true)
@Composable
private fun LakeFileProcessingPreview() {
    LakeFileViewerPreview(LakeViewerState.StillProcessing)
}

@Preview(name = "Load failed", showBackground = true)
@Preview(name = "Load failed, dark", showBackground = true, uiMode = Configuration.UI_MODE_NIGHT_YES)
@Composable
private fun LakeFileFailedPreview() {
    LakeFileViewerPreview(LakeViewerState.Failed(LakeError.Offline))
}

@Preview(name = "PDF unreadable", showBackground = true)
@Composable
private fun LakeFilePdfUnreadablePreview() {
    LakeFileViewerPreview(LakeViewerState.Failed(null, external = File("Pricing sheet.pdf")), fileName = "Pricing sheet.pdf")
}

@Preview(name = "Opened in another app", showBackground = true)
@Composable
private fun LakeFileExternalPreview() {
    LakeFileViewerPreview(LakeViewerState.External(File("Budget.xlsx")), fileName = "Budget.xlsx")
}

private const val PREVIEW_IMAGE_PX = 64
