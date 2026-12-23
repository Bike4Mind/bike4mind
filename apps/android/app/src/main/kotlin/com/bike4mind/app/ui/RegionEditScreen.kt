package com.bike4mind.app.ui

import android.content.res.Configuration
import android.graphics.Bitmap
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.gestures.detectDragGestures
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.systemGestureExclusion
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Scaffold
import androidx.compose.material3.SegmentedButton
import androidx.compose.material3.SegmentedButtonDefaults
import androidx.compose.material3.SingleChoiceSegmentedButtonRow
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TopAppBar
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.PathEffect
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.input.pointer.PointerEventPass
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.tooling.preview.Preview
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.IntSize
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.bike4mind.app.AppGraph
import com.bike4mind.app.R
import com.bike4mind.kit.studio.Box as RegionBox
import com.bike4mind.kit.studio.EditRegion
import com.bike4mind.kit.studio.GenerationModel
import com.bike4mind.kit.studio.RegionEditController
import com.bike4mind.kit.studio.RegionEditState
import com.bike4mind.kit.studio.RegionGeometry
import com.bike4mind.kit.studio.StudioSubmitError
import java.io.IOException
import kotlin.math.roundToInt
import kotlinx.coroutines.CancellationException

/**
 * Draw boxes on an image, say what should change in each, and send it as one region edit. The edit runs in the
 * background: [onStarted] hands over to its Studio tile, and the result lands in the gallery. Twin of apps/ios
 * Features/Studio/RegionEditView.swift.
 */
@Composable
fun RegionEditRoute(
    graph: AppGraph,
    controller: RegionEditController,
    imageUrl: String,
    onClose: () -> Unit,
    onStarted: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val state by controller.state.collectAsStateWithLifecycle()
    var bitmap by remember { mutableStateOf<Bitmap?>(null) }
    var loadFailed by remember { mutableStateOf(false) }
    var attempt by remember { mutableIntStateOf(0) }
    LaunchedEffect(imageUrl, attempt) {
        loadFailed = false
        try {
            bitmap = graph.mediaImages.full(imageUrl)
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (failure: IOException) {
            loadFailed = true
        }
    }
    val started by rememberUpdatedState(onStarted)
    LaunchedEffect(state.started) {
        if (state.started) started()
    }

    RegionEditScreen(
        state = state,
        image = remember(bitmap) { bitmap?.asImageBitmap() },
        loadFailed = loadFailed,
        onRetryLoad = { attempt++ },
        onAdd = { controller.addRegion(it) },
        onSelect = controller::select,
        onMove = controller::moveRegion,
        onPrompt = controller::setPrompt,
        onRemove = controller::removeRegion,
        onModel = controller::selectModel,
        onSubmit = controller::submit,
        onClose = onClose,
        modifier = modifier,
    )
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun RegionEditScreen(
    state: RegionEditState,
    image: ImageBitmap?,
    loadFailed: Boolean,
    onRetryLoad: () -> Unit,
    onAdd: (RegionBox) -> Unit,
    onSelect: (String) -> Unit,
    onMove: (String, RegionBox, Float, Float) -> Unit,
    onPrompt: (String, String) -> Unit,
    onRemove: (String) -> Unit,
    onModel: (String) -> Unit,
    onSubmit: () -> Unit,
    onClose: () -> Unit,
    modifier: Modifier = Modifier,
) {
    Scaffold(
        modifier = modifier,
        topBar = {
            TopAppBar(
                title = { TopBarTitle(stringResource(R.string.region_edit_title)) },
                navigationIcon = {
                    TopBarIconButton(
                        icon = R.drawable.ic_close,
                        label = stringResource(R.string.region_edit_cancel),
                        onClick = onClose,
                        modifier = Modifier.testTag("region-edit-cancel-btn"),
                    )
                },
                actions = {
                    if (state.submitting) {
                        CircularProgressIndicator(modifier = Modifier.padding(horizontal = Spacing.m).testTag("region-edit-submitting"))
                    } else {
                        TextButton(onClick = onSubmit, enabled = state.canSubmit, modifier = Modifier.testTag("region-edit-submit-btn")) {
                            Text(stringResource(R.string.region_edit_submit))
                        }
                    }
                },
            )
        },
    ) { padding ->
        Column(modifier = Modifier.fillMaxSize().padding(padding).imePadding()) {
            // Media canvas: black in both themes so the image and the region outlines keep their contrast.
            Box(modifier = Modifier.weight(1f).fillMaxWidth().background(Color.Black), contentAlignment = Alignment.Center) {
                when {
                    image != null -> RegionCanvas(
                        image = image,
                        regions = state.regions,
                        selectedId = state.selectedId,
                        canAdd = state.canAddRegion,
                        onAdd = onAdd,
                        onSelect = onSelect,
                        onMove = onMove,
                        modifier = Modifier.fillMaxSize(),
                    )
                    loadFailed -> Column(horizontalAlignment = Alignment.CenterHorizontally, modifier = Modifier.testTag("region-edit-load-failed")) {
                        Text(stringResource(R.string.region_edit_load_failed), color = Color.White)
                        TextButton(onClick = onRetryLoad, modifier = Modifier.testTag("region-edit-retry-btn")) {
                            Text(stringResource(R.string.action_try_again))
                        }
                    }
                    else -> CircularProgressIndicator(color = Color.White, modifier = Modifier.testTag("region-edit-loading"))
                }
            }
            RegionList(state = state, onSelect = onSelect, onPrompt = onPrompt, onRemove = onRemove, onModel = onModel)
        }
    }
}

/**
 * The image with its regions. Dragging on a box moves it; dragging anywhere else draws a new one, clipped to the
 * image. Boxes are stored normalised, so they follow the image through rotation and the keyboard resizing it.
 */
@Composable
private fun RegionCanvas(
    image: ImageBitmap,
    regions: List<EditRegion>,
    selectedId: String?,
    canAdd: Boolean,
    onAdd: (RegionBox) -> Unit,
    onSelect: (String) -> Unit,
    onMove: (String, RegionBox, Float, Float) -> Unit,
    modifier: Modifier = Modifier,
) {
    var size by remember { mutableStateOf(IntSize.Zero) }
    var draft by remember { mutableStateOf<RegionBox?>(null) }
    var down by remember { mutableStateOf(Offset.Zero) }
    var latest by remember { mutableStateOf(Offset.Zero) }
    val frame = RegionGeometry.fittedFrame(image.width.toFloat(), image.height.toFloat(), size.width.toFloat(), size.height.toFloat())
    val currentRegions by rememberUpdatedState(regions)
    val currentCanAdd by rememberUpdatedState(canAdd)
    val currentFrame by rememberUpdatedState(frame)
    val add by rememberUpdatedState(onAdd)
    val select by rememberUpdatedState(onSelect)
    val move by rememberUpdatedState(onMove)
    val brand = MaterialTheme.colorScheme.primary
    val density = LocalDensity.current
    val thin = with(density) { OUTLINE.toPx() }
    val exclusionHeight = with(density) { GESTURE_EXCLUSION_LIMIT.toPx() }
    val thick = with(density) { SELECTED_OUTLINE.toPx() }
    val dash = with(density) { floatArrayOf(Spacing.s.toPx(), Spacing.xs.toPx()) }
    val description = stringResource(R.string.region_edit_canvas)

    fun hit(point: Offset): EditRegion? {
        val imageFrame = currentFrame ?: return null
        return currentRegions.lastOrNull { (point.x to point.y) in RegionGeometry.viewRect(it.rect, imageFrame) }
    }

    Box(
        modifier = modifier
            .onSizeChanged { size = it }
            // Otherwise a box started at the screen's edge is taken as the system back gesture. Android honours at
            // most 200dp of exclusion per edge, so the band is centred on the image.
            .systemGestureExclusion {
                val imageFrame = currentFrame ?: return@systemGestureExclusion Rect.Zero
                val half = minOf(imageFrame.height, exclusionHeight) / 2
                val middle = (imageFrame.top + imageFrame.bottom) / 2
                Rect(imageFrame.left, middle - half, imageFrame.right, middle + half)
            }
            .semantics { contentDescription = description }
            .testTag("region-edit-canvas")
            .pointerInput(Unit) { detectTapGestures(onTap = { point -> hit(point)?.let { select(it.id) } }) }
            // detectDragGestures reports a drag only past the touch slop and not the movement that arrives with the
            // lift, so a box would lose its first and last few dp: the real touch-down and last positions come from here.
            .pointerInput(Unit) {
                awaitEachGesture {
                    down = awaitFirstDown(requireUnconsumed = false).position
                    latest = down
                    do {
                        val event = awaitPointerEvent(PointerEventPass.Initial)
                        event.changes.firstOrNull()?.let { latest = it.position }
                    } while (event.changes.any { it.pressed })
                }
            }
            .pointerInput(Unit) {
                var moving: EditRegion? = null
                fun moveTo(point: Offset) {
                    val region = moving ?: return
                    val imageFrame = currentFrame ?: return
                    move(region.id, region.rect, (point.x - down.x) / imageFrame.width, (point.y - down.y) / imageFrame.height)
                }
                detectDragGestures(
                    onDragStart = {
                        moving = hit(down)
                        moving?.let { select(it.id) }
                    },
                    onDrag = { change, _ ->
                        change.consume()
                        if (moving != null) {
                            moveTo(change.position)
                        } else if (currentCanAdd) {
                            draft = RegionBox.spanning(down.x, down.y, change.position.x, change.position.y)
                        }
                    },
                    onDragEnd = {
                        moveTo(latest)
                        val drawn = draft?.let { RegionBox.spanning(down.x, down.y, latest.x, latest.y) }
                        val imageFrame = currentFrame
                        draft = null
                        moving = null
                        if (drawn != null && imageFrame != null) RegionGeometry.normalized(drawn, imageFrame)?.let(add)
                    },
                    onDragCancel = {
                        draft = null
                        moving = null
                    },
                )
            },
    ) {
        Image(bitmap = image, contentDescription = null, contentScale = ContentScale.Fit, modifier = Modifier.fillMaxSize())
        if (frame == null) return@Box
        Canvas(modifier = Modifier.fillMaxSize()) {
            regions.forEach { region ->
                val rect = RegionGeometry.viewRect(region.rect, frame)
                val selected = region.id == selectedId
                drawRect(Color.White.copy(alpha = FILL_ALPHA), Offset(rect.left, rect.top), Size(rect.width, rect.height))
                drawRect(
                    color = if (selected) brand else Color.White,
                    topLeft = Offset(rect.left, rect.top),
                    size = Size(rect.width, rect.height),
                    style = Stroke(width = if (selected) thick else thin),
                )
            }
            draft?.let { rect ->
                drawRect(
                    color = Color.White,
                    topLeft = Offset(rect.left, rect.top),
                    size = Size(rect.width, rect.height),
                    style = Stroke(width = thin, pathEffect = PathEffect.dashPathEffect(dash)),
                )
            }
        }
        regions.forEachIndexed { index, region ->
            val rect = RegionGeometry.viewRect(region.rect, frame)
            Text(
                text = (index + 1).toString(),
                style = MaterialTheme.typography.labelMedium,
                color = Color.White,
                modifier = Modifier
                    .offset { IntOffset(rect.left.roundToInt(), rect.top.roundToInt()) }
                    .background(if (region.id == selectedId) brand else Color.Black.copy(alpha = LABEL_ALPHA))
                    .padding(horizontal = Spacing.xs),
            )
        }
    }
}

@Composable
private fun RegionList(
    state: RegionEditState,
    onSelect: (String) -> Unit,
    onPrompt: (String, String) -> Unit,
    onRemove: (String) -> Unit,
    onModel: (String) -> Unit,
    modifier: Modifier = Modifier,
) {
    // A new box takes the keyboard so its instruction can be typed straight away; a removal does not.
    val focus = remember { FocusRequester() }
    var shownCount by remember { mutableIntStateOf(state.regions.size) }
    LaunchedEffect(state.regions.size) {
        if (state.regions.size > shownCount) runCatching { focus.requestFocus() }
        shownCount = state.regions.size
    }

    Surface(tonalElevation = Spacing.xs / 2, modifier = modifier.fillMaxWidth()) {
        Column(modifier = Modifier.padding(Spacing.m), verticalArrangement = Arrangement.spacedBy(Spacing.s)) {
            if (state.regions.isEmpty()) {
                Text(
                    stringResource(R.string.region_edit_hint),
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                    modifier = Modifier.testTag("region-edit-hint"),
                )
            } else {
                Column(
                    modifier = Modifier.heightIn(max = LIST_HEIGHT).verticalScroll(rememberScrollState()),
                    verticalArrangement = Arrangement.spacedBy(Spacing.s),
                ) {
                    state.regions.forEachIndexed { index, region ->
                        RegionRow(
                            number = index + 1,
                            region = region,
                            onFocus = { onSelect(region.id) },
                            onPrompt = { onPrompt(region.id, it) },
                            onRemove = { onRemove(region.id) },
                            modifier = if (region.id == state.selectedId) Modifier.focusRequester(focus) else Modifier,
                        )
                    }
                }
                if (!state.canAddRegion) {
                    Text(
                        stringResource(R.string.region_edit_limit, RegionGeometry.MAXIMUM_REGIONS),
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
            }
            state.error?.let {
                Text(
                    submitErrorMessage(it),
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.error,
                    modifier = Modifier.testTag("region-edit-error"),
                )
            }
            val models = GenerationModel.regionEditModels
            SingleChoiceSegmentedButtonRow(modifier = Modifier.fillMaxWidth().testTag("region-edit-model")) {
                models.forEachIndexed { index, model ->
                    SegmentedButton(
                        selected = model.id == state.modelId,
                        onClick = { onModel(model.id) },
                        shape = SegmentedButtonDefaults.itemShape(index, models.size),
                        enabled = !state.submitting,
                    ) { Text(model.name) }
                }
            }
        }
    }
}

@Composable
private fun RegionRow(
    number: Int,
    region: EditRegion,
    onFocus: () -> Unit,
    onPrompt: (String) -> Unit,
    onRemove: () -> Unit,
    modifier: Modifier = Modifier,
) {
    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(Spacing.s)) {
        Text(
            text = number.toString(),
            style = MaterialTheme.typography.labelMedium,
            modifier = Modifier
                .background(MaterialTheme.colorScheme.surfaceVariant, CircleShape)
                .padding(horizontal = Spacing.s, vertical = Spacing.xs)
                // The field's label already names the region.
                .clearAndSetSemantics {},
        )
        OutlinedTextField(
            value = region.prompt,
            onValueChange = onPrompt,
            placeholder = { Text(stringResource(R.string.region_edit_prompt)) },
            label = { Text(stringResource(R.string.region_edit_region, number)) },
            singleLine = true,
            modifier = modifier
                .weight(1f)
                .onFocusChanged { if (it.isFocused) onFocus() }
                .testTag("region-edit-prompt-$number"),
        )
        IconButton(onClick = onRemove, modifier = Modifier.testTag("region-edit-remove-$number")) {
            Icon(painterResource(R.drawable.ic_delete), contentDescription = stringResource(R.string.region_edit_remove, number))
        }
    }
}

private val OUTLINE = Spacing.xs / 2
private val SELECTED_OUTLINE = Spacing.xs * 3 / 4
private val LIST_HEIGHT = Spacing.xxl * 4

/** The most of each screen edge Android lets an app take from the back gesture (200dp). */
private val GESTURE_EXCLUSION_LIMIT = Spacing.xl * 6 + Spacing.s
private const val FILL_ALPHA = 0.08f
private const val LABEL_ALPHA = 0.6f

private val PREVIEW_REGIONS = listOf(
    EditRegion("r1", RegionBox(0.1f, 0.2f, 0.5f, 0.6f), "Add a party hat"),
    EditRegion("r2", RegionBox(0.55f, 0.5f, 0.9f, 0.9f)),
)

private const val PREVIEW_IMAGE_WIDTH = 400
private const val PREVIEW_IMAGE_HEIGHT = 300

/** [image] defaults to a blank stand-in for the photo: the canvas behind it is black, so the region outlines still show. */
@Composable
private fun RegionEditPreview(
    state: RegionEditState,
    image: ImageBitmap? = remember { ImageBitmap(PREVIEW_IMAGE_WIDTH, PREVIEW_IMAGE_HEIGHT) },
    loadFailed: Boolean = false,
) {
    B4MTheme {
        RegionEditScreen(
            state = state,
            image = image,
            loadFailed = loadFailed,
            onRetryLoad = {},
            onAdd = {},
            onSelect = {},
            onMove = { _, _, _, _ -> },
            onPrompt = { _, _ -> },
            onRemove = {},
            onModel = {},
            onSubmit = {},
            onClose = {},
        )
    }
}

@Preview(name = "Two regions", showBackground = true)
@Preview(name = "Two regions, dark", showBackground = true, uiMode = Configuration.UI_MODE_NIGHT_YES)
@Composable
private fun RegionEditRegionsPreview() {
    RegionEditPreview(RegionEditState(regions = PREVIEW_REGIONS, selectedId = "r2"))
}

@Preview(name = "No regions yet", showBackground = true)
@Composable
private fun RegionEditEmptyPreview() {
    RegionEditPreview(RegionEditState())
}

@Preview(name = "Loading image", showBackground = true)
@Composable
private fun RegionEditLoadingPreview() {
    RegionEditPreview(RegionEditState(), image = null)
}

@Preview(name = "Image failed", showBackground = true)
@Composable
private fun RegionEditLoadFailedPreview() {
    RegionEditPreview(RegionEditState(), image = null, loadFailed = true)
}

@Preview(name = "Submitting", showBackground = true)
@Composable
private fun RegionEditSubmittingPreview() {
    RegionEditPreview(RegionEditState(regions = PREVIEW_REGIONS.take(1), selectedId = "r1", submitting = true))
}

@Preview(name = "Submit failed", showBackground = true)
@Preview(name = "Submit failed, dark", showBackground = true, uiMode = Configuration.UI_MODE_NIGHT_YES)
@Composable
private fun RegionEditErrorPreview() {
    RegionEditPreview(
        RegionEditState(
            regions = PREVIEW_REGIONS.take(1),
            selectedId = "r1",
            error = StudioSubmitError.Rejected(code = null, message = "That model cannot edit regions."),
        ),
    )
}
