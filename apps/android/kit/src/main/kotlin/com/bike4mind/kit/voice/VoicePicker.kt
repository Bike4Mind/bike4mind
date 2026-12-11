package com.bike4mind.kit.voice

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow

/**
 * Settings' voice picker: the catalog, the pick, and one sample playing at a time. Samples are the provider's
 * static preview clips, so auditioning costs no credits. Twin of apps/ios B4MKit/Voice/VoicePickerViewModel.swift.
 * Call it from one thread, like [VoiceCatalog].
 */
class VoicePicker(
    private val catalog: VoiceCatalog,
    private val samples: VoiceSamplePlaying,
) {
    private val mutablePlayingSampleId = MutableStateFlow<String?>(null)

    /** The voice whose sample is playing, if any. */
    val playingSampleId: StateFlow<String?> = mutablePlayingSampleId.asStateFlow()

    /** Bumped per sample start and stop, so an older sample ending never clears a newer one's state. */
    private var sampleGeneration = 0

    val voices: List<VoiceOption>
        get() = (catalog.state.value as? VoiceCatalog.State.Loaded)?.voices.orEmpty()

    val isLoading: Boolean
        get() = catalog.state.value.let { it == VoiceCatalog.State.Loading || it == VoiceCatalog.State.Idle }

    /** The catalog could not be shown: failed to load, or the workspace has no voices. */
    val isEmpty: Boolean
        get() = when (val state = catalog.state.value) {
            is VoiceCatalog.State.Failed -> true
            is VoiceCatalog.State.Loaded -> state.voices.isEmpty()
            VoiceCatalog.State.Idle, VoiceCatalog.State.Loading, VoiceCatalog.State.Unavailable -> false
        }

    val selectedId: String? get() = catalog.selection.value?.id

    suspend fun load() = catalog.load()

    fun canPlaySample(voice: VoiceOption): Boolean = voice.previewUrl != null

    /** Picks [voice], or on-device speech for null, and stops any sample. */
    suspend fun select(voice: VoiceOption?) {
        catalog.select(voice)
        stopSample()
    }

    /** Plays [voice]'s sample, or stops it when it is the one playing. A sample that fails to load just ends. */
    suspend fun toggleSample(voice: VoiceOption) {
        val url = voice.previewUrl ?: return
        if (mutablePlayingSampleId.value == voice.id) return stopSample()
        sampleGeneration += 1
        val started = sampleGeneration
        samples.stop()
        if (started != sampleGeneration) return
        mutablePlayingSampleId.value = voice.id
        try {
            samples.play(url)
        } catch (e: CancellationException) {
            throw e
        } catch (_: Exception) {
            // A sample that cannot load just ends.
        }
        if (started == sampleGeneration) mutablePlayingSampleId.value = null
    }

    suspend fun stopSample() {
        sampleGeneration += 1
        mutablePlayingSampleId.value = null
        samples.stop()
    }
}
