package com.bike4mind.app.ui

import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.ListItem
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.RadioButton
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.tooling.preview.Preview
import com.bike4mind.app.R
import com.bike4mind.kit.voice.VoiceOption

/** What the reply-voice picker shows; built from kit VoicePicker. */
data class VoicePickerUiState(
    val voices: List<VoiceOption>,
    val selectedId: String?,
    val playingSampleId: String?,
    val loading: Boolean,
    val empty: Boolean,
)

/**
 * The premium voices of this deployment, plus on-device speech. A voice's sample is the provider's static
 * preview, so auditioning costs no credits. Twin of apps/ios Features/Voice voice picker.
 */
@Composable
fun VoicePickerDialog(
    state: VoicePickerUiState,
    onSelect: (VoiceOption?) -> Unit,
    onToggleSample: (VoiceOption) -> Unit,
    onDismiss: () -> Unit,
    modifier: Modifier = Modifier,
) {
    AlertDialog(
        onDismissRequest = onDismiss,
        modifier = modifier.testTag("voice-picker"),
        title = { Text(stringResource(R.string.voice_picker_title)) },
        confirmButton = {
            TextButton(onClick = onDismiss, modifier = Modifier.testTag("voice-picker-done-btn")) {
                Text(stringResource(R.string.voice_picker_done))
            }
        },
        text = {
            LazyColumn(modifier = Modifier.fillMaxWidth().heightIn(max = Spacing.xxl * 8).selectableGroup()) {
                item(key = "device") {
                    VoiceRow(
                        name = stringResource(R.string.voice_picker_device),
                        detail = stringResource(R.string.voice_picker_device_detail),
                        selected = state.selectedId == null,
                        onSelect = { onSelect(null) },
                        tag = "voice-picker-device",
                    )
                }
                when {
                    state.loading -> item(key = "loading") {
                        ListItem(
                            headlineContent = { Text(stringResource(R.string.voice_picker_loading)) },
                            leadingContent = { CircularProgressIndicator() },
                        )
                    }
                    state.empty -> item(key = "empty") {
                        Text(
                            stringResource(R.string.voice_picker_empty),
                            style = MaterialTheme.typography.bodySmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                    }
                    else -> items(state.voices, key = { it.id }) { voice ->
                        VoiceRow(
                            name = voice.name,
                            detail = voice.labels.values.joinToString(", ").ifEmpty { null },
                            selected = state.selectedId == voice.id,
                            onSelect = { onSelect(voice) },
                            tag = "voice-picker-${voice.id}",
                            sample = voice.previewUrl?.let {
                                {
                                    val playing = state.playingSampleId == voice.id
                                    IconButton(onClick = { onToggleSample(voice) }, modifier = Modifier.testTag("voice-picker-sample-${voice.id}")) {
                                        Icon(
                                            painterResource(if (playing) R.drawable.ic_stop else R.drawable.ic_music_note),
                                            contentDescription = stringResource(
                                                if (playing) R.string.voice_picker_stop_sample else R.string.voice_picker_play_sample,
                                                voice.name,
                                            ),
                                        )
                                    }
                                }
                            },
                        )
                    }
                }
            }
        },
    )
}

@Composable
private fun VoiceRow(
    name: String,
    detail: String?,
    selected: Boolean,
    onSelect: () -> Unit,
    tag: String,
    sample: (@Composable () -> Unit)? = null,
) {
    ListItem(
        headlineContent = { Text(name) },
        supportingContent = detail?.let { { Text(it) } },
        leadingContent = { RadioButton(selected = selected, onClick = null) },
        trailingContent = sample,
        modifier = Modifier.selectable(selected = selected, role = Role.RadioButton, onClick = onSelect).testTag(tag),
    )
}

@Preview(showBackground = true)
@Composable
private fun VoicePickerPreview() {
    B4MTheme {
        VoicePickerDialog(
            state = VoicePickerUiState(
                voices = listOf(
                    VoiceOption("v1", "Rachel", mapOf("accent" to "american"), previewUrl = "https://example.com/r.mp3"),
                    VoiceOption("v2", "George", mapOf("accent" to "british")),
                ),
                selectedId = "v1",
                playingSampleId = "v1",
                loading = false,
                empty = false,
            ),
            onSelect = {},
            onToggleSample = {},
            onDismiss = {},
        )
    }
}

@Preview(showBackground = true)
@Composable
private fun VoicePickerLoadingPreview() {
    B4MTheme {
        VoicePickerDialog(
            state = VoicePickerUiState(emptyList(), selectedId = null, playingSampleId = null, loading = true, empty = false),
            onSelect = {},
            onToggleSample = {},
            onDismiss = {},
        )
    }
}
