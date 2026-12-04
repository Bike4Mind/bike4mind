package com.bike4mind.app.ui

import android.graphics.Bitmap
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.ime
import androidx.compose.foundation.layout.navigationBars
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.union
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AssistChip
import androidx.compose.material3.Button
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.FilterChip
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.SegmentedButton
import androidx.compose.material3.SegmentedButtonDefaults
import androidx.compose.material3.SingleChoiceSegmentedButtonRow
import androidx.compose.material3.Slider
import androidx.compose.material3.Surface
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.tooling.preview.Preview
import com.bike4mind.app.R
import com.bike4mind.kit.media.MediaItem
import com.bike4mind.kit.studio.AudioSupport
import com.bike4mind.kit.studio.DurationRule
import com.bike4mind.kit.studio.GenerationFailure
import com.bike4mind.kit.studio.GenerationHandle
import com.bike4mind.kit.studio.GenerationKind
import com.bike4mind.kit.studio.GenerationModel
import com.bike4mind.kit.studio.GenerationParams
import com.bike4mind.kit.studio.GenerationPhase
import com.bike4mind.kit.studio.ModelCapabilities
import com.bike4mind.kit.studio.ParamControl
import com.bike4mind.kit.studio.ParamKey
import com.bike4mind.kit.studio.ParamValue
import com.bike4mind.kit.studio.ParamsNote
import com.bike4mind.kit.studio.StudioCreateState
import com.bike4mind.kit.studio.StudioInput
import com.bike4mind.kit.studio.StudioSubmitError
import com.bike4mind.kit.studio.TrackedGeneration
import kotlin.math.roundToInt
import kotlin.math.roundToLong
import kotlin.random.Random

/**
 * Studio's create bar: Image / Video / Music, a model menu, the settings summary, a prompt and Generate. Stateless:
 * the state and every change go through StudioCreateController. Twin of apps/ios Features/Studio/StudioCreateBar.swift.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun StudioCreateBar(
    state: StudioCreateState,
    onKind: (GenerationKind) -> Unit,
    onModel: (GenerationModel) -> Unit,
    onPrompt: (String) -> Unit,
    onSubmit: () -> Unit,
    onSettings: () -> Unit,
    modifier: Modifier = Modifier,
    onRemoveInput: (StudioInput) -> Unit = {},
    photo: @Composable (() -> Unit)? = null,
    inputThumbnail: suspend (MediaItem) -> Bitmap? = { null },
) {
    Surface(tonalElevation = BAR_ELEVATION, modifier = modifier.testTag("studio-create")) {
        Column(
            // Inside the surface, so its color runs under the gesture bar; the keyboard covers that bar when it shows.
            modifier = Modifier
                .fillMaxWidth()
                .windowInsetsPadding(WindowInsets.navigationBars.union(WindowInsets.ime))
                .padding(horizontal = Spacing.m, vertical = Spacing.s),
            verticalArrangement = Arrangement.spacedBy(Spacing.s),
        ) {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(Spacing.s)) {
                SingleChoiceSegmentedButtonRow(modifier = Modifier.weight(1f).testTag("studio-create-kind")) {
                    GenerationKind.promptable.forEachIndexed { index, kind ->
                        SegmentedButton(
                            selected = kind == state.kind,
                            onClick = { onKind(kind) },
                            shape = SegmentedButtonDefaults.itemShape(index, GenerationKind.promptable.size),
                            modifier = Modifier.testTag("studio-create-kind-${kind.name.lowercase()}"),
                        ) { Text(kindTitle(kind), maxLines = 1) }
                    }
                }
                ModelMenu(state, onModel)
            }
            val controls = state.controls
            val credits = state.estimatedCredits
            if (controls.isNotEmpty() || credits != null) {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    if (controls.isNotEmpty()) {
                        val summary = paramsSummary(controls, state.params) ?: stringResource(R.string.studio_model_defaults)
                        val label = stringResource(R.string.studio_settings, summary)
                        AssistChip(
                            onClick = onSettings,
                            label = { Text(summary, maxLines = 1, overflow = TextOverflow.Ellipsis) },
                            modifier = Modifier.weight(1f, fill = false).semantics { contentDescription = label }.testTag("studio-create-params"),
                        )
                    }
                    Spacer(Modifier.weight(1f))
                    if (credits != null) {
                        Text(
                            stringResource(R.string.studio_credits, credits),
                            style = MaterialTheme.typography.labelMedium,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                            modifier = Modifier.testTag("studio-create-cost"),
                        )
                    }
                }
            }
            state.note?.let {
                Text(noteText(it), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.testTag("studio-create-params-note"))
            }
            state.error?.let {
                Text(submitErrorMessage(it), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.error, modifier = Modifier.testTag("studio-create-error"))
            }
            if (state.videoInputs.isNotEmpty()) {
                StudioInputChips(state.videoInputs, state.inputIssue, onRemoveInput, thumbnail = inputThumbnail)
            }
            // Trimmed, as canSubmit counts it.
            val promptLength = state.prompt.trim().length
            Row(verticalAlignment = Alignment.Bottom, horizontalArrangement = Arrangement.spacedBy(Spacing.s)) {
                photo?.invoke()
                OutlinedTextField(
                    value = state.prompt,
                    onValueChange = onPrompt,
                    placeholder = { Text(promptPlaceholder(state.kind)) },
                    maxLines = PROMPT_MAX_LINES,
                    isError = promptLength > StudioCreateState.MAXIMUM_PROMPT_LENGTH,
                    supportingText = if (promptLength >= PROMPT_COUNTER_FROM) {
                        { Text(stringResource(R.string.studio_prompt_length, promptLength, StudioCreateState.MAXIMUM_PROMPT_LENGTH)) }
                    } else {
                        null
                    },
                    modifier = Modifier.weight(1f).testTag("studio-create-prompt"),
                )
                Button(onClick = onSubmit, enabled = state.canSubmit, modifier = Modifier.testTag("studio-create-generate")) {
                    if (state.submitting) {
                        CircularProgressIndicator(modifier = Modifier.size(Spacing.m), strokeWidth = Spacing.xs / 2)
                    } else {
                        Text(stringResource(R.string.studio_generate))
                    }
                }
            }
        }
    }
}

@Composable
private fun ModelMenu(state: StudioCreateState, onModel: (GenerationModel) -> Unit) {
    val selected = state.selectedModel
    if (selected == null) {
        if (state.models[state.kind] == null) {
            CircularProgressIndicator(modifier = Modifier.size(Spacing.l).testTag("studio-create-model-loading"))
        } else {
            Text(stringResource(R.string.studio_no_models), style = MaterialTheme.typography.labelMedium, modifier = Modifier.testTag("studio-create-no-models"))
        }
        return
    }
    var expanded by remember { mutableStateOf(false) }
    val description = stringResource(R.string.studio_model, selected.name)
    Box {
        TextButton(
            onClick = { expanded = true },
            modifier = Modifier.semantics { contentDescription = description }.testTag("studio-create-model"),
        ) { Text(selected.name, maxLines = 1, overflow = TextOverflow.Ellipsis) }
        DropdownMenu(expanded = expanded, onDismissRequest = { expanded = false }) {
            state.availableModels.forEach { model ->
                DropdownMenuItem(
                    text = { Text(model.name) },
                    onClick = {
                        expanded = false
                        onModel(model)
                    },
                    modifier = Modifier.testTag("studio-create-model-${model.id}"),
                )
            }
        }
    }
}

/** Every parameter the selected model takes, drawn by control kind, never by model, in a bottom sheet. */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun StudioSettingsSheet(
    state: StudioCreateState,
    onSet: (ParamControl, ParamValue?) -> Unit,
    onReset: () -> Unit,
    onDismiss: () -> Unit,
) {
    ModalBottomSheet(onDismissRequest = onDismiss) {
        StudioSettings(state, onSet, onReset, onDismiss)
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
internal fun StudioSettings(
    state: StudioCreateState,
    onSet: (ParamControl, ParamValue?) -> Unit,
    onReset: () -> Unit,
    onDone: () -> Unit,
    modifier: Modifier = Modifier,
) {
    Column(
        modifier = modifier.fillMaxWidth().verticalScroll(rememberScrollState()).padding(horizontal = Spacing.m, vertical = Spacing.s).testTag("studio-params"),
        verticalArrangement = Arrangement.spacedBy(Spacing.m),
    ) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            TextButton(onClick = onReset, enabled = !state.params.isEmpty, modifier = Modifier.testTag("studio-params-reset")) {
                Text(stringResource(R.string.studio_settings_reset))
            }
            Text(
                state.selectedModel?.name.orEmpty(),
                style = MaterialTheme.typography.titleMedium,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f).padding(horizontal = Spacing.s),
            )
            TextButton(onClick = onDone, modifier = Modifier.testTag("studio-params-done")) { Text(stringResource(R.string.studio_settings_done)) }
        }
        state.controls.forEach { control ->
            ControlRow(control, state.params.valueFor(control)) { onSet(control, it) }
        }
        state.estimatedCredits?.let { credits ->
            Row(modifier = Modifier.fillMaxWidth().testTag("studio-params-cost")) {
                Text(stringResource(R.string.studio_estimated_cost), modifier = Modifier.weight(1f))
                Text(stringResource(R.string.studio_credits, credits))
            }
        }
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun ControlRow(control: ParamControl, value: ParamValue?, onChange: (ParamValue?) -> Unit) {
    val tag = "studio-param-${control.key.name.lowercase()}"
    val title = paramTitle(control.key)
    when (val kind = control.kind) {
        is ParamControl.Kind.Choice -> Column(verticalArrangement = Arrangement.spacedBy(Spacing.xs)) {
            Text(title, style = MaterialTheme.typography.labelLarge)
            FlowRow(horizontalArrangement = Arrangement.spacedBy(Spacing.s), modifier = Modifier.testTag(tag)) {
                // A null default means the server picks; offer that as a real choice so it can be restored.
                if (control.defaultValue == null) {
                    FilterChip(selected = value == null, onClick = { onChange(null) }, label = { Text(stringResource(R.string.studio_param_default)) })
                }
                kind.options.forEach { option ->
                    FilterChip(selected = option == value, onClick = { onChange(option) }, label = { Text(valueLabel(control.key, option)) })
                }
            }
        }
        is ParamControl.Kind.Range -> Column {
            val current = value?.number ?: kind.min
            Text("$title: ${valueLabel(control.key, ParamValue.Number(current))}", style = MaterialTheme.typography.labelLarge)
            Slider(
                value = current.toFloat(),
                onValueChange = { onChange(ParamValue.Number(snap(it.toDouble(), kind))) },
                valueRange = kind.min.toFloat()..kind.max.toFloat(),
                steps = (((kind.max - kind.min) / kind.step).roundToInt() - 1).coerceAtLeast(0),
                modifier = Modifier.testTag(tag),
            )
        }
        ParamControl.Kind.Toggle -> Row(verticalAlignment = Alignment.CenterVertically) {
            Text(title, style = MaterialTheme.typography.labelLarge, modifier = Modifier.weight(1f))
            Switch(checked = value?.flag ?: false, onCheckedChange = { onChange(ParamValue.Flag(it)) }, modifier = Modifier.testTag(tag))
        }
        ParamControl.Kind.Seed -> Column(verticalArrangement = Arrangement.spacedBy(Spacing.xs)) {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(Spacing.s)) {
                OutlinedTextField(
                    value = value?.number?.roundToLong()?.toString().orEmpty(),
                    onValueChange = { typed -> onChange(seedValue(typed)) },
                    label = { Text(title) },
                    placeholder = { Text(stringResource(R.string.studio_seed_random)) },
                    singleLine = true,
                    keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Number),
                    modifier = Modifier.weight(1f).testTag(tag),
                )
                TextButton(
                    onClick = { onChange(ParamValue.Number(Random.nextLong(0, ParamControl.MAXIMUM_SEED.toLong() + 1).toDouble())) },
                    modifier = Modifier.testTag("$tag-roll"),
                ) { Text(stringResource(R.string.studio_seed_random)) }
            }
            Text(stringResource(R.string.studio_seed_hint), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
        }
        is ParamControl.Kind.Text -> OutlinedTextField(
            value = value?.text.orEmpty(),
            onValueChange = { typed -> onChange(typed.take(kind.maxCharacters).ifEmpty { null }?.let(ParamValue::Text)) },
            label = { Text(title) },
            supportingText = { Text(stringResource(R.string.studio_lyrics_limit, kind.maxCharacters)) },
            minLines = 3,
            maxLines = 10,
            modifier = Modifier.fillMaxWidth().testTag(tag),
        )
    }
}

/** Digits only, capped at the largest seed the providers take; empty clears it. */
internal fun seedValue(typed: String): ParamValue? {
    val digits = typed.filter { it in '0'..'9' }
    if (digits.isEmpty()) return null
    val number = digits.toBigInteger().min(ParamControl.MAXIMUM_SEED.toLong().toBigInteger())
    return ParamValue.Number(number.toDouble())
}

private fun snap(value: Double, range: ParamControl.Kind.Range): Double =
    (range.min + ((value - range.min) / range.step).roundToLong() * range.step).coerceIn(range.min, range.max)

/**
 * What Studio is making now: progress while it runs, the result or the reason once it settles. Tapping a tile lists
 * what it can do. [thumbnail] loads a finished image's preview. Twin of apps/ios GenerationTilesView.swift.
 */
@Composable
internal fun GenerationTiles(
    generations: List<TrackedGeneration>,
    onOpen: (TrackedGeneration) -> Unit,
    onUseSettings: (GenerationHandle) -> Unit,
    onCancel: (TrackedGeneration) -> Unit,
    onDismiss: (TrackedGeneration) -> Unit,
    modifier: Modifier = Modifier,
    cancelFailed: Boolean = false,
    thumbnail: suspend (TrackedGeneration) -> Bitmap? = { null },
) {
    Column(modifier = modifier.testTag("studio-generations")) {
        LazyRow(
            horizontalArrangement = Arrangement.spacedBy(Spacing.s),
            modifier = Modifier.fillMaxWidth().padding(vertical = Spacing.s),
            contentPadding = PaddingValues(horizontal = Spacing.m),
        ) {
            items(generations, key = { it.id }) { generation ->
                GenerationTile(generation, onOpen, onUseSettings, onCancel, onDismiss, thumbnail)
            }
        }
        if (cancelFailed) {
            Text(
                stringResource(R.string.studio_tile_cancel_failed),
                color = MaterialTheme.colorScheme.error,
                style = MaterialTheme.typography.bodySmall,
                modifier = Modifier.padding(horizontal = Spacing.m),
            )
        }
    }
}

@Composable
private fun GenerationTile(
    generation: TrackedGeneration,
    onOpen: (TrackedGeneration) -> Unit,
    onUseSettings: (GenerationHandle) -> Unit,
    onCancel: (TrackedGeneration) -> Unit,
    onDismiss: (TrackedGeneration) -> Unit,
    thumbnail: suspend (TrackedGeneration) -> Bitmap?,
) {
    var menu by remember { mutableStateOf(false) }
    val phase = generation.phase
    val status = if (generation.trackingStopped) stringResource(R.string.studio_tile_tracking_stopped) else statusText(phase)
    val description = stringResource(R.string.studio_tile_description, kindTitle(generation.handle.kind), generation.handle.prompt, status)
    val canOpen = phase == GenerationPhase.Succeeded && generation.resultUrl != null && generation.resultFileId != null
    // Images and Scenes cannot stop once a provider has them; a queued one can still be withdrawn.
    val canCancel = !phase.isTerminal && (generation.handle.kind !in UNSTOPPABLE_KINDS || phase == GenerationPhase.Queued)
    Column(modifier = Modifier.width(TILE_SIZE)) {
        Box {
            Box(
                modifier = Modifier
                    .size(TILE_SIZE)
                    .background(MaterialTheme.colorScheme.surfaceVariant, MaterialTheme.shapes.medium)
                    .clickable(role = Role.Button, onClickLabel = stringResource(R.string.studio_tile_actions)) { menu = true }
                    .semantics { contentDescription = description }
                    .testTag("studio-generation-${generation.id}"),
                contentAlignment = Alignment.Center,
            ) {
                if (generation.trackingStopped) {
                    Text(stringResource(R.string.studio_tile_tracking_stopped), style = MaterialTheme.typography.labelLarge)
                } else when (phase) {
                    GenerationPhase.Queued -> CircularProgressIndicator()
                    is GenerationPhase.Running -> phase.progress?.let { CircularProgressIndicator(progress = { it.toFloat().coerceIn(0f, 1f) }) } ?: CircularProgressIndicator()
                    GenerationPhase.Succeeded -> {
                        val bitmap by produceState<Bitmap?>(null, generation.id, generation.resultUrl) {
                            value = if (generation.handle.kind == GenerationKind.IMAGE) thumbnail(generation) else null
                        }
                        val loaded = bitmap
                        if (loaded != null) {
                            Image(loaded.asImageBitmap(), contentDescription = null, contentScale = ContentScale.Crop, modifier = Modifier.fillMaxSize())
                        } else {
                            Text(kindTitle(generation.handle.kind), style = MaterialTheme.typography.labelLarge)
                        }
                    }
                    is GenerationPhase.Failed -> Text(stringResource(R.string.studio_tile_failed), color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.labelLarge)
                    GenerationPhase.Cancelled -> Text(stringResource(R.string.studio_tile_cancelled), style = MaterialTheme.typography.labelLarge)
                }
            }
            DropdownMenu(expanded = menu, onDismissRequest = { menu = false }) {
                if (phase is GenerationPhase.Failed) {
                    DropdownMenuItem(text = { Text(failureMessage(phase.failure)) }, onClick = {}, enabled = false)
                }
                if (canOpen) {
                    MenuItem(R.string.studio_tile_open, "studio-generation-open") { menu = false; onOpen(generation) }
                }
                // A generation saved before settings were recorded has no model or values to restore.
                if (generation.handle.modelId != null) {
                    MenuItem(R.string.studio_tile_use_settings, "studio-generation-use-settings") { menu = false; onUseSettings(generation.handle) }
                }
                if (canCancel) {
                    MenuItem(R.string.studio_tile_cancel, "studio-generation-cancel") { menu = false; onCancel(generation) }
                }
                if (generation.canDismiss) {
                    MenuItem(R.string.studio_tile_dismiss, "studio-generation-dismiss") { menu = false; onDismiss(generation) }
                }
            }
        }
        Text(
            generation.handle.prompt,
            style = MaterialTheme.typography.labelSmall,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier.padding(top = Spacing.xs),
        )
    }
}

@Composable
private fun MenuItem(label: Int, tag: String, onClick: () -> Unit) {
    DropdownMenuItem(text = { Text(stringResource(label)) }, onClick = onClick, modifier = Modifier.testTag(tag))
}

@Composable
private fun kindTitle(kind: GenerationKind): String = when (kind) {
    GenerationKind.IMAGE -> stringResource(R.string.studio_kind_image)
    GenerationKind.VIDEO -> stringResource(R.string.studio_kind_video)
    GenerationKind.MUSIC -> stringResource(R.string.studio_kind_music)
    GenerationKind.SCENE -> stringResource(R.string.studio_kind_scene)
}

@Composable
private fun promptPlaceholder(kind: GenerationKind): String = when (kind) {
    GenerationKind.IMAGE -> stringResource(R.string.studio_prompt_image)
    GenerationKind.VIDEO, GenerationKind.SCENE -> stringResource(R.string.studio_prompt_video)
    GenerationKind.MUSIC -> stringResource(R.string.studio_prompt_music)
}

@Composable
private fun statusText(phase: GenerationPhase): String = when (phase) {
    GenerationPhase.Queued -> stringResource(R.string.studio_tile_queued)
    is GenerationPhase.Running -> stringResource(R.string.studio_tile_running)
    GenerationPhase.Succeeded -> stringResource(R.string.studio_tile_done)
    is GenerationPhase.Failed -> failureMessage(phase.failure)
    GenerationPhase.Cancelled -> stringResource(R.string.studio_tile_cancelled)
}

@Composable
internal fun paramTitle(key: ParamKey): String = stringResource(
    when (key) {
        ParamKey.SIZE -> R.string.studio_param_size
        ParamKey.QUALITY -> R.string.studio_param_quality
        ParamKey.COUNT -> R.string.studio_param_count
        ParamKey.SEED -> R.string.studio_param_seed
        ParamKey.TRANSPARENT_BACKGROUND -> R.string.studio_param_transparent_background
        ParamKey.ASPECT_RATIO -> R.string.studio_param_aspect_ratio
        ParamKey.DURATION -> R.string.studio_param_duration
        ParamKey.RESOLUTION -> R.string.studio_param_resolution
        ParamKey.AUDIO -> R.string.studio_param_audio
        ParamKey.INSTRUMENTAL -> R.string.studio_param_instrumental
        ParamKey.LYRICS -> R.string.studio_param_lyrics
    },
)

/** A short label for a value, as in the summary chip and on a choice. */
@Composable
private fun valueLabel(key: ParamKey, value: ParamValue): String = when {
    key == ParamKey.SIZE && value is ParamValue.Text -> value.text.replace('x', '\u00D7')
    key == ParamKey.QUALITY && value is ParamValue.Text -> value.text.replaceFirstChar { it.uppercase() }
    key == ParamKey.DURATION && value is ParamValue.Number -> stringResource(R.string.studio_value_seconds, format(value.number))
    key == ParamKey.COUNT && value is ParamValue.Number -> value.number.toInt().let { pluralStringResource(R.plurals.studio_value_images, it, it) }
    key == ParamKey.SEED && value is ParamValue.Number -> stringResource(R.string.studio_value_seed, format(value.number))
    key == ParamKey.AUDIO && value is ParamValue.Flag -> stringResource(if (value.flag) R.string.studio_value_with_audio else R.string.studio_value_silent)
    key == ParamKey.TRANSPARENT_BACKGROUND && value == ParamValue.Flag(true) -> stringResource(R.string.studio_value_transparent)
    key == ParamKey.INSTRUMENTAL && value == ParamValue.Flag(true) -> stringResource(R.string.studio_value_instrumental)
    key == ParamKey.LYRICS -> stringResource(R.string.studio_value_lyrics)
    value is ParamValue.Flag -> stringResource(if (value.flag) R.string.studio_value_on else R.string.studio_value_off, paramTitle(key).lowercase())
    value is ParamValue.Number -> format(value.number)
    else -> value.text.orEmpty()
}

/** "16:9 . 8s . 1080p" for the changed values, in sheet order; null when nothing changed. */
@Composable
private fun paramsSummary(controls: List<ParamControl>, params: GenerationParams): String? {
    val parts = controls.mapNotNull { control -> params[control.key]?.let { valueLabel(control.key, it) } }
    return if (parts.isEmpty()) null else parts.joinToString(stringResource(R.string.studio_value_separator))
}

private fun format(number: Double): String = if (number == Math.rint(number)) number.toLong().toString() else number.toString()

@Composable
private fun noteText(note: ParamsNote): String = when (note) {
    is ParamsNote.Reset -> stringResource(R.string.studio_note_reset, note.model, joinedOr(note.keys.map { paramTitle(it).lowercase() }))
    is ParamsNote.Restored -> listOfNotNull(
        if (note.originalMissing) stringResource(R.string.studio_note_model_missing, note.model) else null,
        if (note.someDropped) stringResource(R.string.studio_note_some_dropped, note.model) else null,
    ).joinToString(" ")
}

@Composable
private fun joinedOr(names: List<String>): String {
    if (names.size < 2) return names.firstOrNull().orEmpty()
    return stringResource(R.string.studio_list_or, names.dropLast(1).joinToString(", "), names.last())
}

@Composable
internal fun failureMessage(failure: GenerationFailure): String = stringResource(
    when (failure) {
        GenerationFailure.InsufficientCredits -> R.string.studio_failure_credits
        GenerationFailure.SpendCapExceeded -> R.string.studio_failure_spend_cap
        GenerationFailure.Blocked -> R.string.studio_failure_blocked
        GenerationFailure.ModelUnavailable -> R.string.studio_failure_model
        is GenerationFailure.Other -> R.string.studio_failure_other
    },
)

@Composable
internal fun submitErrorMessage(error: StudioSubmitError): String = when (error) {
    is StudioSubmitError.Refused -> failureMessage(error.failure)
    is StudioSubmitError.Rejected -> error.message
    is StudioSubmitError.Load -> errorMessage(error.error)
}

private val UNSTOPPABLE_KINDS = setOf(GenerationKind.IMAGE, GenerationKind.SCENE)
private val BAR_ELEVATION = Spacing.xs / 2
private val TILE_SIZE = Spacing.xxl * 2
private const val PROMPT_MAX_LINES = 5

/** The length counter shows from here, so a long prompt sees the limit coming. */
private const val PROMPT_COUNTER_FROM = 3600

private val PREVIEW_VIDEO = GenerationModel(
    "veo-4",
    "Veo 4",
    ModelCapabilities.Video(
        duration = DurationRule.Discrete(listOf(4.0, 8.0)),
        aspectRatios = listOf("16:9", "9:16"),
        resolutions = listOf("720p", "1080p"),
        defaultDuration = 8.0,
        defaultAspectRatio = "16:9",
        defaultResolution = "720p",
        audio = AudioSupport.OPTIONAL,
        creditsPerSecond = mapOf("720p" to 10.0, "1080p" to 20.0),
    ),
)

private val PREVIEW_STATE = StudioCreateState(
    kind = GenerationKind.VIDEO,
    prompt = "Waves at dusk",
    models = mapOf(GenerationKind.VIDEO to listOf(PREVIEW_VIDEO)),
    paramsByKind = mapOf(GenerationKind.VIDEO to GenerationParams(mapOf(ParamKey.ASPECT_RATIO to ParamValue.Text("9:16")))),
    note = ParamsNote.Reset("Veo 4", listOf(ParamKey.RESOLUTION)),
)

@Preview(showBackground = true)
@Composable
private fun StudioCreateBarPreview() {
    B4MTheme { StudioCreateBar(PREVIEW_STATE, onKind = {}, onModel = {}, onPrompt = {}, onSubmit = {}, onSettings = {}) }
}

@Preview(showBackground = true)
@Composable
private fun StudioSettingsPreview() {
    B4MTheme { StudioSettings(PREVIEW_STATE, onSet = { _, _ -> }, onReset = {}, onDone = {}) }
}

@Preview(showBackground = true)
@Composable
private fun GenerationTilesPreview() {
    fun tile(id: String, phase: GenerationPhase) =
        TrackedGeneration(GenerationHandle(GenerationKind.VIDEO, id, "Waves at dusk", 0, "veo-4"), phase)
    B4MTheme {
        GenerationTiles(
            generations = listOf(
                tile("j1", GenerationPhase.Running(0.4)),
                tile("j2", GenerationPhase.Succeeded),
                tile("j3", GenerationPhase.Failed(GenerationFailure.InsufficientCredits)),
            ),
            onOpen = {},
            onUseSettings = {},
            onCancel = {},
            onDismiss = {},
        )
    }
}
