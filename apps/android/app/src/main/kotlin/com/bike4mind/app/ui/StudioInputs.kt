package com.bike4mind.app.ui

import android.graphics.Bitmap
import android.net.Uri
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.PickVisualMediaRequest
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.Image
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.Icon
import androidx.compose.material3.InputChip
import androidx.compose.material3.InputChipDefaults
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalResources
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.testTagsAsResourceId
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.tooling.preview.Preview
import com.bike4mind.app.R
import com.bike4mind.app.capture.CaptureFiles
import com.bike4mind.app.capture.PickedFile
import com.bike4mind.kit.media.MediaItem
import com.bike4mind.kit.studio.InputIssue
import com.bike4mind.kit.studio.PhotoUploadFailure
import com.bike4mind.kit.studio.StudioInput
import com.bike4mind.kit.studio.StudioSeed
import com.bike4mind.kit.studio.TurnInto
import com.bike4mind.kit.studio.TurnIntoAction
import com.bike4mind.kit.studio.VideoInputRole
import java.io.File
import java.time.Instant
import kotlinx.coroutines.launch

/** "Start from a photo": take or choose one; [onPicked] gets a local copy to upload. Shows progress while [busy]. */
@Composable
internal fun StudioPhotoButton(busy: Boolean, onPicked: (PickedFile) -> Unit, onProblem: () -> Unit, modifier: Modifier = Modifier) {
    val context = LocalContext.current
    val resources = LocalResources.current
    val scope = rememberCoroutineScope()
    var expanded by remember { mutableStateOf(false) }
    // Survives the camera app taking the foreground (and this activity being recreated behind it).
    var photoPath by rememberSaveable { mutableStateOf<String?>(null) }
    val takePhoto = rememberLauncherForActivityResult(ActivityResultContracts.TakePicture()) { saved ->
        val file = photoPath?.let(::File)
        photoPath = null
        if (file == null) return@rememberLauncherForActivityResult
        if (saved && file.length() > 0) {
            onPicked(PickedFile(file, resources.getString(R.string.capture_photo_name, CaptureFiles.stamp()), "image/jpeg"))
        } else {
            file.delete()
        }
    }
    val choose = rememberLauncherForActivityResult(ActivityResultContracts.PickVisualMedia()) { uri: Uri? ->
        if (uri == null) return@rememberLauncherForActivityResult
        scope.launch { CaptureFiles.copy(context, uri)?.let(onPicked) ?: onProblem() }
    }

    Box(modifier = modifier, contentAlignment = Alignment.Center) {
        if (busy) {
            CircularProgressIndicator(modifier = Modifier.size(Spacing.l).testTag("studio-photo-uploading"))
        } else {
            TopBarIconButton(
                icon = R.drawable.ic_add_photo,
                label = stringResource(R.string.studio_photo),
                onClick = { expanded = true },
                modifier = Modifier.testTag("studio-photo-menu"),
            )
        }
        // The menu is its own window, so the activity's testTagsAsResourceId does not reach it.
        DropdownMenu(expanded = expanded, onDismissRequest = { expanded = false }, modifier = Modifier.semantics { testTagsAsResourceId = true }) {
            DropdownMenuItem(
                text = { Text(stringResource(R.string.capture_take_photo)) },
                onClick = {
                    expanded = false
                    val (file, uri) = CaptureFiles.newPhoto(context)
                    photoPath = file.path
                    runCatching { takePhoto.launch(uri) }.onFailure {
                        photoPath = null
                        file.delete()
                        onProblem()
                    }
                },
                modifier = Modifier.testTag("studio-photo-camera-btn"),
            )
            DropdownMenuItem(
                text = { Text(stringResource(R.string.studio_photo_choose)) },
                onClick = {
                    expanded = false
                    choose.launch(PickVisualMediaRequest(ActivityResultContracts.PickVisualMedia.ImageOnly))
                },
                modifier = Modifier.testTag("studio-photo-library-btn"),
            )
        }
    }
}

/** The images attached to a video, each with its role and a remove button, and why they cannot be sent yet. */
@Composable
internal fun StudioInputChips(
    inputs: List<StudioInput>,
    issue: InputIssue?,
    onRemove: (StudioInput) -> Unit,
    modifier: Modifier = Modifier,
    thumbnail: suspend (MediaItem) -> Bitmap? = { null },
) {
    Column(modifier = modifier.testTag("studio-inputs"), verticalArrangement = Arrangement.spacedBy(Spacing.xs)) {
        Row(modifier = Modifier.horizontalScroll(rememberScrollState()), horizontalArrangement = Arrangement.spacedBy(Spacing.s)) {
            inputs.forEach { input ->
                val removeLabel = stringResource(R.string.studio_input_remove, roleTitle(input.role))
                InputChip(
                    selected = false,
                    onClick = { onRemove(input) },
                    label = { Text(roleTitle(input.role), maxLines = 1) },
                    avatar = { InputThumbnail(input.item, thumbnail) },
                    trailingIcon = {
                        Icon(painterResource(R.drawable.ic_close), contentDescription = removeLabel, modifier = Modifier.size(InputChipDefaults.IconSize))
                    },
                    modifier = Modifier.testTag("studio-input-${input.role.wire}"),
                )
            }
        }
        issue?.let {
            Text(
                stringResource(if (it == InputIssue.NEEDS_START_FRAME) R.string.studio_input_needs_start else R.string.studio_input_no_model),
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.error,
                modifier = Modifier.testTag("studio-inputs-issue"),
            )
        }
    }
}

@Composable
private fun InputThumbnail(item: MediaItem, thumbnail: suspend (MediaItem) -> Bitmap?) {
    val bitmap by produceState<Bitmap?>(null, item.id) { value = thumbnail(item) }
    bitmap?.let {
        Image(it.asImageBitmap(), contentDescription = null, contentScale = ContentScale.Crop, modifier = Modifier.size(InputChipDefaults.AvatarSize))
    }
}

/**
 * "Turn into..." on an image: Animate, Arrive at this, or Morph into another gallery image. [current] is what the
 * create bar holds, so "Arrive at this" keeps an attached start frame. [onSeed] hands the result to the create bar.
 */
@Composable
internal fun TurnIntoMenu(
    item: MediaItem,
    current: List<StudioInput>,
    images: List<MediaItem>,
    onSeed: (StudioSeed) -> Unit,
    modifier: Modifier = Modifier,
    thumbnail: suspend (MediaItem) -> Bitmap? = { null },
) {
    val actions = TurnInto.actions(item)
    if (actions.isEmpty()) return
    var expanded by remember { mutableStateOf(false) }
    var picksMorph by remember { mutableStateOf(false) }
    Box(modifier = modifier) {
        TopBarIconButton(
            icon = R.drawable.ic_movie,
            label = stringResource(R.string.studio_turn_into),
            onClick = { expanded = true },
            modifier = Modifier.testTag("media-detail-turn-into-btn"),
        )
        DropdownMenu(expanded = expanded, onDismissRequest = { expanded = false }, modifier = Modifier.semantics { testTagsAsResourceId = true }) {
            actions.forEach { action ->
                DropdownMenuItem(
                    text = { Text(actionTitle(action)) },
                    onClick = {
                        expanded = false
                        if (action == TurnIntoAction.MORPH) picksMorph = true else TurnInto.seed(action, item, current = current)?.let(onSeed)
                    },
                    modifier = Modifier.testTag("media-detail-turn-into-${action.name.lowercase()}"),
                )
            }
        }
    }
    if (picksMorph) {
        val others = images.filter { TurnInto.seed(TurnIntoAction.MORPH, item, secondImage = it) != null }
        AlertDialog(
            onDismissRequest = { picksMorph = false },
            title = { Text(stringResource(R.string.studio_morph_title)) },
            text = {
                if (others.isEmpty()) {
                    Text(stringResource(R.string.studio_morph_none))
                } else {
                    LazyColumn(modifier = Modifier.heightIn(max = MORPH_LIST_MAX_HEIGHT).testTag("studio-morph-list")) {
                        items(others, key = { it.id }) { other ->
                            Row(
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(Spacing.m),
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .clickable {
                                        picksMorph = false
                                        TurnInto.seed(TurnIntoAction.MORPH, item, secondImage = other, current = current)?.let(onSeed)
                                    }
                                    .padding(vertical = Spacing.s)
                                    .testTag("studio-morph-${other.id}"),
                            ) {
                                MorphThumbnail(other, thumbnail)
                                Text(other.prompt ?: other.fileName, maxLines = 2, overflow = TextOverflow.Ellipsis)
                            }
                        }
                    }
                }
            },
            confirmButton = {},
            dismissButton = { TextButton(onClick = { picksMorph = false }) { Text(stringResource(R.string.studio_morph_cancel)) } },
        )
    }
}

@Composable
private fun MorphThumbnail(item: MediaItem, thumbnail: suspend (MediaItem) -> Bitmap?) {
    val bitmap by produceState<Bitmap?>(null, item.id) { value = thumbnail(item) }
    Box(modifier = Modifier.size(Spacing.xxl)) {
        bitmap?.let { Image(it.asImageBitmap(), contentDescription = null, contentScale = ContentScale.Crop, modifier = Modifier.size(Spacing.xxl)) }
    }
}

@Composable
internal fun roleTitle(role: VideoInputRole): String = stringResource(
    when (role) {
        VideoInputRole.FIRST_FRAME -> R.string.studio_role_start
        VideoInputRole.LAST_FRAME -> R.string.studio_role_end
        VideoInputRole.REFERENCE -> R.string.studio_role_reference
        VideoInputRole.STYLE -> R.string.studio_role_style
    },
)

@Composable
private fun actionTitle(action: TurnIntoAction): String = stringResource(
    when (action) {
        TurnIntoAction.ANIMATE -> R.string.studio_turn_into_animate
        TurnIntoAction.ARRIVE_AT -> R.string.studio_turn_into_arrive
        TurnIntoAction.MORPH -> R.string.studio_turn_into_morph
    },
)

internal fun photoProblem(failure: PhotoUploadFailure?): Int = when (failure) {
    PhotoUploadFailure.Blocked -> R.string.studio_photo_blocked
    PhotoUploadFailure.NotReady -> R.string.studio_photo_not_ready
    is PhotoUploadFailure.Load, null -> R.string.studio_photo_failed
}

private val MORPH_LIST_MAX_HEIGHT = Spacing.xxl * 6

@Preview(showBackground = true)
@Composable
private fun StudioInputChipsPreview() {
    val photo = MediaItem("p1", com.bike4mind.kit.media.MediaKind.IMAGE, "Photo.jpg", "image/jpeg", Instant.EPOCH)
    B4MTheme {
        StudioInputChips(
            inputs = listOf(StudioInput(VideoInputRole.FIRST_FRAME, photo), StudioInput(VideoInputRole.LAST_FRAME, photo.copy(id = "p2"))),
            issue = InputIssue.NO_MODEL,
            onRemove = {},
        )
    }
}
