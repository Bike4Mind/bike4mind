package com.bike4mind.kit.studio

import com.bike4mind.kit.media.MediaItem
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch

data class RegionEditState(
    val regions: List<EditRegion> = emptyList(),
    val selectedId: String? = null,
    val modelId: String = GenerationModel.regionEditModels.first().id,
    val submitting: Boolean = false,
    val error: StudioSubmitError? = null,
    /** The edit started; the screen closes and its tile takes over. */
    val started: Boolean = false,
) {
    val canAddRegion: Boolean get() = regions.size < RegionGeometry.MAXIMUM_REGIONS

    val canSubmit: Boolean get() = !submitting && !started && regions.isNotEmpty() && regions.all { it.prompt.isNotBlank() }
}

/**
 * Boxes drawn on one image, each with what should change in it, sent as one edit that the tracker then follows.
 * Twin of apps/ios RegionEditViewModel (B4MKit/Studio/StudioViewModels.swift).
 */
class RegionEditController(
    val item: MediaItem,
    private val api: StudioApi,
    private val tracker: GenerationTracker,
    private val scope: CoroutineScope,
    private val now: () -> Long = System::currentTimeMillis,
) {
    private val mutableState = MutableStateFlow(RegionEditState())
    val state: StateFlow<RegionEditState> = mutableState.asStateFlow()

    private var nextId = 0

    /** Adds a normalised box and selects it. Null once the limit is reached. */
    fun addRegion(rect: Box): EditRegion? {
        if (!state.value.canAddRegion) return null
        val region = EditRegion("r${++nextId}", rect)
        mutableState.update { it.copy(regions = it.regions + region, selectedId = region.id, error = null) }
        return region
    }

    fun select(id: String) {
        mutableState.update { state -> if (state.regions.any { it.id == id }) state.copy(selectedId = id) else state }
    }

    /**
     * Places a region at [from] (where it was when the drag began) moved by the drag's whole normalised offset, kept
     * inside the image. Measured from the start rather than step by step, so a box held against an edge follows the
     * finger again as soon as it comes back.
     */
    fun moveRegion(id: String, from: Box, dx: Float, dy: Float) {
        val rect = RegionGeometry.moved(from, dx, dy)
        mutableState.update { state -> state.copy(regions = state.regions.map { if (it.id == id) it.copy(rect = rect) else it }) }
    }

    fun setPrompt(id: String, prompt: String) {
        mutableState.update { state -> state.copy(regions = state.regions.map { if (it.id == id) it.copy(prompt = prompt) else it }) }
    }

    fun removeRegion(id: String) {
        mutableState.update { state ->
            val regions = state.regions.filterNot { it.id == id }
            state.copy(regions = regions, selectedId = if (state.selectedId == id) regions.lastOrNull()?.id else state.selectedId)
        }
    }

    fun selectModel(id: String) {
        if (GenerationModel.regionEditModels.none { it.id == id }) return
        mutableState.update { it.copy(modelId = id) }
    }

    fun dismissError() {
        mutableState.update { it.copy(error = null) }
    }

    /** Starts the edit of the item's Files entry and hands it to the tracker. Ignored while one is starting. */
    fun submit() {
        val current = state.value
        if (!current.canSubmit) return
        mutableState.update { it.copy(submitting = true, error = null) }
        scope.launch {
            try {
                val admittedEpoch = tracker.awaitReady()
                val handle = api.editImage(ImageEditRequest(item.id, current.modelId, current.regions), now())
                tracker.track(handle, admittedEpoch)
                mutableState.update { it.copy(submitting = false, started = true) }
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (failure: Exception) {
                mutableState.update { it.copy(submitting = false, error = StudioSubmitError.from(failure)) }
            }
        }
    }
}
