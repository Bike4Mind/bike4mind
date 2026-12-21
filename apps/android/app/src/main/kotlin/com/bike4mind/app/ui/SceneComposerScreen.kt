package com.bike4mind.app.ui

import android.content.res.Configuration
import android.graphics.Bitmap
import androidx.annotation.DrawableRes
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.Image
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListScope
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.selection.selectable
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.RadioButton
import androidx.compose.material3.Scaffold
import androidx.compose.material3.SegmentedButton
import androidx.compose.material3.SegmentedButtonDefaults
import androidx.compose.material3.SingleChoiceSegmentedButtonRow
import androidx.compose.material3.Surface
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TopAppBar
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.produceState
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.tooling.preview.Preview
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.bike4mind.app.AppGraph
import com.bike4mind.app.R
import com.bike4mind.kit.media.MediaItem
import com.bike4mind.kit.media.MediaKind
import com.bike4mind.kit.studio.SceneAudioFit
import com.bike4mind.kit.studio.SceneChoices
import com.bike4mind.kit.studio.SceneComposerController
import com.bike4mind.kit.studio.SceneComposerState
import com.bike4mind.kit.studio.SceneDraft
import com.bike4mind.kit.studio.SceneIssue
import com.bike4mind.kit.studio.StudioSubmitError
import java.time.Instant

/**
 * A Scene: one video and one music track from the person's own gallery, composed into a single shareable clip. Opened
 * from "Add music" on a video or "Put on a video" on a track; the item it starts from fills its slot. The job runs in
 * the background: [onStarted] hands over to its Studio tile. Twin of apps/ios Features/Studio/SceneComposerView.swift.
 */
@Composable
fun SceneComposerRoute(
    graph: AppGraph,
    controller: SceneComposerController,
    onClose: () -> Unit,
    onStarted: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val state by controller.state.collectAsStateWithLifecycle()
    val started by rememberUpdatedState(onStarted)
    LaunchedEffect(state.started) {
        if (state.started) started()
    }

    SceneComposerScreen(
        state = state,
        onPick = controller::pick,
        onClearCover = controller::clearCover,
        onFit = controller::setFit,
        onFades = controller::setFades,
        onTitle = controller::setTitle,
        onSubmit = controller::submit,
        onClose = onClose,
        modifier = modifier,
        thumbnail = graph.mediaImages::thumbnail,
    )
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun SceneComposerScreen(
    state: SceneComposerState,
    onPick: (MediaItem) -> Unit,
    onClearCover: () -> Unit,
    onFit: (SceneAudioFit) -> Unit,
    onFades: (Boolean) -> Unit,
    onTitle: (String) -> Unit,
    onSubmit: () -> Unit,
    onClose: () -> Unit,
    modifier: Modifier = Modifier,
    thumbnail: suspend (MediaItem) -> Bitmap? = { null },
) {
    val draft = state.draft
    Scaffold(
        modifier = modifier,
        topBar = {
            TopAppBar(
                title = { TopBarTitle(stringResource(R.string.scene_title)) },
                navigationIcon = {
                    TopBarIconButton(
                        icon = R.drawable.ic_close,
                        label = stringResource(R.string.scene_cancel),
                        onClick = onClose,
                        modifier = Modifier.testTag("scene-cancel-btn"),
                    )
                },
                actions = {
                    if (state.submitting) {
                        CircularProgressIndicator(modifier = Modifier.padding(horizontal = Spacing.m).testTag("scene-submitting"))
                    } else {
                        TextButton(onClick = onSubmit, enabled = state.canSubmit, modifier = Modifier.testTag("scene-compose-btn")) {
                            Text(stringResource(R.string.scene_compose))
                        }
                    }
                },
            )
        },
    ) { padding ->
        LazyColumn(
            modifier = Modifier.fillMaxSize().padding(padding).imePadding().testTag("scene-sheet"),
            contentPadding = PaddingValues(vertical = Spacing.s),
        ) {
            slot(MediaKind.VIDEO, draft.video, state, onPick)
            slot(MediaKind.AUDIO, draft.audio, state, onPick)
            item(key = "fit") { FitSection(draft, onFit, onFades) }
            item(key = "cover") { CoverSection(draft.cover, state.covers, onPick, onClearCover, thumbnail) }
            item(key = "title") { TitleSection(draft, onTitle) }
            if (draft.issue != null || state.error != null) {
                item(key = "message") {
                    val message = draft.issue?.let { issueMessage(it) } ?: state.error?.let { submitErrorMessage(it) }.orEmpty()
                    Text(
                        message,
                        style = MaterialTheme.typography.bodySmall,
                        color = if (state.error != null) MaterialTheme.colorScheme.error else MaterialTheme.colorScheme.onSurfaceVariant,
                        modifier = Modifier.padding(horizontal = Spacing.m, vertical = Spacing.s).testTag("scene-message"),
                    )
                }
            }
        }
    }
}

/** The slot the item started in shows that item; the open slot lists the person's files of that kind. */
private fun LazyListScope.slot(kind: MediaKind, picked: MediaItem?, state: SceneComposerState, onPick: (MediaItem) -> Unit) {
    val video = kind == MediaKind.VIDEO
    item(key = "header-$kind") { SectionHeader(stringResource(if (video) R.string.scene_picture else R.string.scene_soundtrack)) }
    if (state.openSlot != kind) {
        if (picked != null) item(key = "picked-$kind") { MediaRow(picked, selected = true, onClick = null) }
        return
    }
    when (val partners = state.partners) {
        SceneChoices.Loading -> item(key = "loading-$kind") {
            Box(modifier = Modifier.fillMaxWidth().padding(Spacing.m), contentAlignment = Alignment.Center) {
                CircularProgressIndicator(modifier = Modifier.testTag("scene-partner-loading"))
            }
        }
        SceneChoices.Failed -> item(key = "failed-$kind") {
            Note(stringResource(if (video) R.string.scene_videos_failed else R.string.scene_music_failed), "scene-partner-failed")
        }
        is SceneChoices.Loaded -> if (partners.items.isEmpty()) {
            item(key = "empty-$kind") { Note(stringResource(if (video) R.string.scene_no_videos else R.string.scene_no_music), "scene-partner-empty") }
        } else {
            items(partners.items, key = { "partner-${it.id}" }) { item ->
                MediaRow(item, selected = item.id == picked?.id, onClick = { onPick(item) }, modifier = Modifier.testTag("scene-partner-${item.id}"))
            }
        }
    }
}

@Composable
private fun SectionHeader(title: String, modifier: Modifier = Modifier) {
    Text(
        title,
        style = MaterialTheme.typography.titleSmall,
        color = MaterialTheme.colorScheme.primary,
        modifier = modifier.padding(start = Spacing.m, end = Spacing.m, top = Spacing.m, bottom = Spacing.xs),
    )
}

@Composable
private fun Note(text: String, tag: String, modifier: Modifier = Modifier) {
    Text(
        text,
        style = MaterialTheme.typography.bodyMedium,
        color = MaterialTheme.colorScheme.onSurfaceVariant,
        modifier = modifier.padding(horizontal = Spacing.m, vertical = Spacing.s).testTag(tag),
    )
}

/** One video or track. [onClick] null shows a fixed pick. */
@Composable
private fun MediaRow(item: MediaItem, selected: Boolean, onClick: (() -> Unit)?, modifier: Modifier = Modifier) {
    val rowModifier = if (onClick != null) {
        Modifier.selectable(selected = selected, onClick = onClick, role = Role.RadioButton)
    } else {
        Modifier.semantics { this.selected = selected }
    }
    Row(
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(Spacing.m),
        modifier = modifier.fillMaxWidth().then(rowModifier).padding(horizontal = Spacing.m, vertical = Spacing.s),
    ) {
        Icon(
            painterResource(kindIcon(item.kind)),
            contentDescription = null,
            tint = MaterialTheme.colorScheme.onSurfaceVariant,
        )
        Column(modifier = Modifier.weight(1f)) {
            Text(item.displayTitle ?: kindName(item.kind), maxLines = 1, overflow = TextOverflow.Ellipsis)
            item.prompt?.takeIf { it.isNotBlank() }?.let {
                Text(
                    it,
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
        }
        if (onClick != null) RadioButton(selected = selected, onClick = null)
    }
}

@DrawableRes
private fun kindIcon(kind: MediaKind): Int = if (kind == MediaKind.AUDIO) R.drawable.ic_music_note else R.drawable.ic_movie

@Composable
private fun FitSection(draft: SceneDraft, onFit: (SceneAudioFit) -> Unit, onFades: (Boolean) -> Unit, modifier: Modifier = Modifier) {
    Column(modifier = modifier) {
        SectionHeader(stringResource(R.string.scene_music))
        Column(modifier = Modifier.padding(horizontal = Spacing.m), verticalArrangement = Arrangement.spacedBy(Spacing.s)) {
            val fits = SceneAudioFit.entries
            SingleChoiceSegmentedButtonRow(modifier = Modifier.fillMaxWidth().testTag("scene-fit")) {
                fits.forEachIndexed { index, fit ->
                    SegmentedButton(
                        selected = fit == draft.fit,
                        onClick = { onFit(fit) },
                        shape = SegmentedButtonDefaults.itemShape(index, fits.size),
                        modifier = Modifier.testTag("scene-fit-${fit.wire}"),
                    ) { Text(stringResource(if (fit == SceneAudioFit.TRIM) R.string.scene_fit_trim else R.string.scene_fit_loop)) }
                }
            }
            Text(
                stringResource(if (draft.fit == SceneAudioFit.TRIM) R.string.scene_fit_trim_hint else R.string.scene_fit_loop_hint),
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
            Row(
                verticalAlignment = Alignment.CenterVertically,
                modifier = Modifier
                    .fillMaxWidth()
                    .selectable(selected = draft.fades, onClick = { onFades(!draft.fades) }, role = Role.Switch)
                    .testTag("scene-fade-toggle"),
            ) {
                Text(stringResource(R.string.scene_fade), modifier = Modifier.weight(1f))
                Switch(checked = draft.fades, onCheckedChange = null)
            }
        }
    }
}

@Composable
private fun CoverSection(
    cover: MediaItem?,
    covers: SceneChoices,
    onPick: (MediaItem) -> Unit,
    onClear: () -> Unit,
    thumbnail: suspend (MediaItem) -> Bitmap?,
    modifier: Modifier = Modifier,
) {
    Column(modifier = modifier) {
        SectionHeader(stringResource(R.string.scene_cover))
        val images = (covers as? SceneChoices.Loaded)?.items.orEmpty()
        LazyRow(
            contentPadding = PaddingValues(horizontal = Spacing.m, vertical = Spacing.xs),
            horizontalArrangement = Arrangement.spacedBy(Spacing.s),
            modifier = Modifier.testTag("scene-covers"),
        ) {
            item(key = "none") {
                val label = stringResource(R.string.scene_cover_none)
                CoverTile(selected = cover == null, label = label, onClick = onClear, modifier = Modifier.testTag("scene-cover-none")) {
                    Text(label, style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                }
            }
            items(images, key = { it.id }) { image ->
                val bitmap by produceState<Bitmap?>(null, image.id) { value = thumbnail(image) }
                CoverTile(
                    selected = cover?.id == image.id,
                    label = stringResource(R.string.scene_cover_item, image.displayTitle ?: kindName(image.kind)),
                    onClick = { onPick(image) },
                    modifier = Modifier.testTag("scene-cover-${image.id}"),
                ) {
                    bitmap?.let { Image(it.asImageBitmap(), contentDescription = null, contentScale = ContentScale.Crop, modifier = Modifier.fillMaxSize()) }
                }
            }
        }
    }
}

@Composable
private fun CoverTile(selected: Boolean, label: String, onClick: () -> Unit, modifier: Modifier = Modifier, content: @Composable () -> Unit) {
    val shape = MaterialTheme.shapes.medium
    Surface(
        shape = shape,
        color = MaterialTheme.colorScheme.surfaceVariant,
        border = if (selected) BorderStroke(COVER_BORDER, MaterialTheme.colorScheme.primary) else null,
        modifier = modifier
            .size(COVER_SIZE)
            .clip(shape)
            .selectable(selected = selected, onClick = onClick, role = Role.RadioButton)
            .semantics { contentDescription = label },
    ) {
        Box(contentAlignment = Alignment.Center) { content() }
    }
}

@Composable
private fun TitleSection(draft: SceneDraft, onTitle: (String) -> Unit, modifier: Modifier = Modifier) {
    Column(modifier = modifier.padding(horizontal = Spacing.m, vertical = Spacing.s), verticalArrangement = Arrangement.spacedBy(Spacing.xs)) {
        HorizontalDivider(modifier = Modifier.padding(bottom = Spacing.s))
        OutlinedTextField(
            value = draft.title,
            onValueChange = onTitle,
            label = { Text(stringResource(R.string.scene_title_field)) },
            singleLine = true,
            isError = draft.issue == SceneIssue.TITLE_TOO_LONG,
            modifier = Modifier.fillMaxWidth().testTag("scene-title-field"),
        )
        Text(
            stringResource(R.string.scene_footer),
            style = MaterialTheme.typography.bodySmall,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
    }
}

@Composable
private fun issueMessage(issue: SceneIssue): String = when (issue) {
    SceneIssue.NEEDS_VIDEO -> stringResource(R.string.scene_needs_video)
    SceneIssue.NEEDS_AUDIO -> stringResource(R.string.scene_needs_audio)
    SceneIssue.TITLE_TOO_LONG -> stringResource(R.string.scene_title_too_long, SceneDraft.MAXIMUM_TITLE_LENGTH)
}

private val COVER_SIZE = Spacing.xxl + Spacing.m
private val COVER_BORDER = Spacing.xs * 3 / 4

private val PREVIEW_VIDEO = MediaItem("v1", MediaKind.VIDEO, "Waves at dusk.mp4", "video/mp4", Instant.EPOCH, prompt = "Slow waves at dusk")
private val PREVIEW_TRACKS = listOf(
    MediaItem("a1", MediaKind.AUDIO, "Beach waltz.mp3", "audio/mpeg", Instant.EPOCH, prompt = "A gentle waltz"),
    MediaItem("a2", MediaKind.AUDIO, "Night drive.mp3", "audio/mpeg", Instant.EPOCH),
)
private val PREVIEW_READY = SceneDraft(video = PREVIEW_VIDEO, audio = PREVIEW_TRACKS[0])

@Composable
private fun ScenePreview(state: SceneComposerState) {
    B4MTheme {
        SceneComposerScreen(
            state = state,
            onPick = {},
            onClearCover = {},
            onFit = {},
            onFades = {},
            onTitle = {},
            onSubmit = {},
            onClose = {},
        )
    }
}

@Preview(name = "Picking music", showBackground = true)
@Preview(name = "Picking music, dark", showBackground = true, uiMode = Configuration.UI_MODE_NIGHT_YES)
@Composable
private fun SceneComposerPickingPreview() {
    ScenePreview(
        SceneComposerState(
            draft = PREVIEW_READY,
            openSlot = MediaKind.AUDIO,
            partners = SceneChoices.Loaded(PREVIEW_TRACKS),
            covers = SceneChoices.Loaded(emptyList()),
        ),
    )
}

@Preview(name = "Loading videos", showBackground = true)
@Composable
private fun SceneComposerLoadingPreview() {
    ScenePreview(SceneComposerState(draft = SceneDraft(audio = PREVIEW_TRACKS[1]), openSlot = MediaKind.VIDEO))
}

@Preview(name = "Videos failed", showBackground = true)
@Composable
private fun SceneComposerFailedPreview() {
    ScenePreview(
        SceneComposerState(draft = SceneDraft(audio = PREVIEW_TRACKS[1]), openSlot = MediaKind.VIDEO, partners = SceneChoices.Failed),
    )
}

@Preview(name = "No music yet", showBackground = true)
@Composable
private fun SceneComposerEmptyPreview() {
    ScenePreview(
        SceneComposerState(
            draft = SceneDraft(video = PREVIEW_VIDEO),
            openSlot = MediaKind.AUDIO,
            partners = SceneChoices.Loaded(emptyList()),
            covers = SceneChoices.Loaded(emptyList()),
        ),
    )
}

@Preview(name = "Title too long", showBackground = true)
@Composable
private fun SceneComposerTitleTooLongPreview() {
    ScenePreview(
        SceneComposerState(
            draft = PREVIEW_READY.copy(title = "a".repeat(SceneDraft.MAXIMUM_TITLE_LENGTH + 1)),
            openSlot = null,
            covers = SceneChoices.Loaded(emptyList()),
        ),
    )
}

@Preview(name = "Submitting", showBackground = true)
@Composable
private fun SceneComposerSubmittingPreview() {
    ScenePreview(
        SceneComposerState(draft = PREVIEW_READY, openSlot = null, covers = SceneChoices.Loaded(emptyList()), submitting = true),
    )
}

@Preview(name = "Submit failed", showBackground = true)
@Preview(name = "Submit failed, dark", showBackground = true, uiMode = Configuration.UI_MODE_NIGHT_YES)
@Composable
private fun SceneComposerErrorPreview() {
    ScenePreview(
        SceneComposerState(
            draft = PREVIEW_READY,
            openSlot = null,
            covers = SceneChoices.Loaded(emptyList()),
            error = StudioSubmitError.Rejected(code = null, message = "The video is too long for a Scene."),
        ),
    )
}
