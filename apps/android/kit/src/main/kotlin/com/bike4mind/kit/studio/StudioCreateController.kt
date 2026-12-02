package com.bike4mind.kit.studio

import com.bike4mind.kit.media.MediaError
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch

/** Why a create did not start. */
sealed interface StudioSubmitError {
    /** Refused with a reason the person can act on (credits, model, content). */
    data class Refused(val failure: GenerationFailure) : StudioSubmitError

    /** Refused a value with the server's own reason, shown as sent so the wording matches the web app. */
    data class Rejected(val code: String?, val message: String) : StudioSubmitError
    data class Load(val error: MediaError) : StudioSubmitError

    companion object {
        fun from(failure: Exception): StudioSubmitError = when (failure) {
            is StudioRequestException -> {
                val message = failure.serverMessage
                if (failure.failure is GenerationFailure.Other && !message.isNullOrBlank()) Rejected(failure.code, message) else Refused(failure.failure)
            }
            else -> Load(MediaError.from(failure))
        }
    }
}

/** What a model switch or "Use these settings" changed in the settings; the app words it. */
sealed interface ParamsNote {
    /** [model] does not take [keys], so they went back to its defaults. */
    data class Reset(val model: String, val keys: List<ParamKey>) : ParamsNote

    /** Restoring a generation's settings: its model is gone ([originalMissing]) or some values do not apply. */
    data class Restored(val model: String, val originalMissing: Boolean, val someDropped: Boolean) : ParamsNote
}

data class StudioCreateState(
    val kind: GenerationKind = GenerationKind.IMAGE,
    val prompt: String = "",
    val models: Map<GenerationKind, List<GenerationModel>> = emptyMap(),
    val selectedModelIds: Map<GenerationKind, String> = emptyMap(),
    /** Changed values per kind, kept while switching kinds so nothing is lost. */
    val paramsByKind: Map<GenerationKind, GenerationParams> = emptyMap(),
    val note: ParamsNote? = null,
    val submitting: Boolean = false,
    val error: StudioSubmitError? = null,
) {
    val availableModels: List<GenerationModel> get() = models[kind].orEmpty()

    /** Null while the kind's list is loading, or when it has no models. */
    val selectedModel: GenerationModel?
        get() = availableModels.firstOrNull { it.id == selectedModelIds[kind] } ?: availableModels.firstOrNull()

    val params: GenerationParams get() = paramsByKind[kind] ?: GenerationParams()

    /** The sheet's controls for the selected model, in display order. */
    val controls: List<ParamControl> get() = ParamControls.forCapabilities(selectedModel?.capabilities, params)

    val estimatedCredits: Int? get() = CreditEstimate.credits(selectedModel?.capabilities, params)

    val canSubmit: Boolean
        get() {
            val trimmed = prompt.trim()
            return !submitting && selectedModel != null && trimmed.isNotEmpty() && trimmed.length <= MAXIMUM_PROMPT_LENGTH
        }

    companion object {
        /** The video and music routes cap prompts at this length; the image route accepts the same. */
        const val MAXIMUM_PROMPT_LENGTH = 4000
    }
}

/**
 * The Studio create bar: pick a kind and a model, set what the model takes, type a prompt, generate. Twin of apps/ios
 * StudioCreateViewModel (B4MKit/Studio/StudioViewModels.swift), without its "Turn into..." inputs.
 */
class StudioCreateController(
    private val api: StudioApi,
    private val catalog: StudioModelCatalog,
    private val tracker: GenerationTracker,
    private val scope: CoroutineScope,
    private val now: () -> Long = System::currentTimeMillis,
) {
    // Lists the catalog already holds are there on the first frame.
    private val mutableState = MutableStateFlow(StudioCreateState(models = catalog.lists.value))
    val state: StateFlow<StudioCreateState> = mutableState.asStateFlow()

    init {
        scope.launch {
            catalog.lists.collect { lists ->
                // A fallback stays until the server's list lands; the catalog never stores one.
                mutableState.update { it.copy(models = it.models + lists) }
            }
        }
    }

    private var settingsRevision = 0L

    fun selectKind(kind: GenerationKind) {
        settingsRevision++
        mutableState.update { it.copy(kind = kind, note = null, error = null) }
        loadModels()
    }

    fun setPrompt(prompt: String) {
        mutableState.update { it.copy(prompt = prompt) }
    }

    /** Loads the current kind's list. A failed image load falls back to a known model; video and music stay empty. */
    fun loadModels() {
        val kind = state.value.kind
        scope.launch { load(kind) }
    }

    private suspend fun load(kind: GenerationKind) {
        catalog.refresh(kind)
        // Copied here rather than left to the collector, so a caller reading the list next sees it.
        catalog.lists.value[kind]?.let { list ->
            mutableState.update { it.copy(models = it.models + (kind to list)) }
            return
        }
        val fallback = GenerationModel.fallback(kind) ?: return
        mutableState.update { if (it.models[kind] == null) it.copy(models = it.models + (kind to listOf(fallback))) else it }
    }

    /** Switches model, keeping the values the new one also takes and naming the ones it does not. */
    fun selectModel(model: GenerationModel) {
        settingsRevision++
        mutableState.update { state ->
            val (kept, dropped) = state.params.carriedTo(model.capabilities)
            state.copy(
                selectedModelIds = state.selectedModelIds + (state.kind to model.id),
                paramsByKind = state.paramsByKind + (state.kind to kept),
                note = if (dropped.isEmpty()) null else ParamsNote.Reset(model.name, dropped),
            )
        }
    }

    fun setParam(control: ParamControl, value: ParamValue?) {
        settingsRevision++
        mutableState.update { state ->
            var updated = state.params.with(control, value)
            if (control.key == ParamKey.INSTRUMENTAL && value?.flag == true) updated = updated.without(ParamKey.LYRICS)
            state.copy(paramsByKind = state.paramsByKind + (state.kind to updated), note = null)
        }
    }

    fun resetParams() {
        settingsRevision++
        mutableState.update { it.copy(paramsByKind = it.paramsByKind - it.kind, note = null) }
    }

    fun dismissError() {
        mutableState.update { it.copy(error = null) }
    }

    /**
     * "Use these settings" from a tile: its kind, model and values, carried over like a model switch so a model since
     * removed falls back cleanly. Its prompt fills the bar only when nothing is typed.
     */
    fun useSettings(handle: GenerationHandle) {
        val revision = ++settingsRevision
        mutableState.update { it.copy(kind = handle.kind, error = null) }
        scope.launch {
            load(handle.kind)
            if (revision != settingsRevision) return@launch
            mutableState.update { state ->
                if (revision != settingsRevision || state.kind != handle.kind) return@update state
                val original = state.availableModels.firstOrNull { it.id == handle.modelId }
                val selected = state.copy(
                    selectedModelIds = if (original != null) state.selectedModelIds + (handle.kind to original.id) else state.selectedModelIds,
                )
                val (kept, dropped) = (handle.params ?: GenerationParams()).carriedTo(selected.selectedModel?.capabilities)
                val name = selected.selectedModel?.name.orEmpty()
                selected.copy(
                    paramsByKind = selected.paramsByKind + (handle.kind to kept),
                    note = if (original == null || dropped.isNotEmpty()) ParamsNote.Restored(name, original == null, dropped.isNotEmpty()) else null,
                    prompt = if (selected.prompt.isBlank()) handle.prompt else selected.prompt,
                )
            }
        }
    }

    /** What a generation was made with, against its model's controls; null when nothing changed or nothing to label it. */
    fun controlsFor(handle: GenerationHandle): List<ParamControl>? {
        val params = handle.params?.takeUnless { it.isEmpty } ?: return null
        val capabilities = state.value.models[handle.kind]?.firstOrNull { it.id == handle.modelId }?.capabilities ?: return null
        return ParamControls.forCapabilities(capabilities, params)
    }

    /** Starts the generation and hands it to the tracker. Ignored while one is starting. */
    fun submit() {
        val current = state.value
        val model = current.selectedModel
        if (!current.canSubmit || model == null) return
        mutableState.update { it.copy(submitting = true, error = null) }
        scope.launch {
            val request = GenerationRequest(current.kind, current.prompt.trim(), model.id, current.params)
            try {
                val admittedEpoch = tracker.awaitReady()
                api.generate(request, now()).forEach { tracker.track(it, admittedEpoch) }
                mutableState.update { it.copy(submitting = false, prompt = if (it.prompt == current.prompt) "" else it.prompt) }
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (failure: Exception) {
                mutableState.update { it.copy(submitting = false, error = StudioSubmitError.from(failure)) }
            }
        }
    }
}
