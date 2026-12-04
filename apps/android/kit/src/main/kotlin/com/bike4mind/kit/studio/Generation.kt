package com.bike4mind.kit.studio

import com.bike4mind.kit.media.MediaKind
import kotlinx.serialization.Serializable

/**
 * What Studio makes. Video and music run as generation jobs, images as image jobs, and a Scene as a compose job made
 * from existing files rather than a prompt. Twin of apps/ios B4MKit/Studio/Generation.swift.
 */
@Serializable
enum class GenerationKind(val mediaKind: MediaKind) {
    IMAGE(MediaKind.IMAGE),
    VIDEO(MediaKind.VIDEO),
    MUSIC(MediaKind.AUDIO),
    SCENE(MediaKind.VIDEO),
    ;

    companion object {
        /** The kinds the create bar offers: a Scene starts from a file, not a prompt. */
        val promptable = listOf(IMAGE, VIDEO, MUSIC)
    }
}

/** A model Studio can offer for one kind. [capabilities] null means the list did not describe it: no controls. */
data class GenerationModel(
    val id: String,
    val name: String,
    val capabilities: ModelCapabilities? = null,
) {
    companion object {
        /** Used when the image list cannot be loaded. Video and music have no safe default. */
        fun fallback(kind: GenerationKind): GenerationModel? =
            if (kind == GenerationKind.IMAGE) GenerationModel("gpt-image-2", "GPT Image 2") else null

        /**
         * The only image models the server takes `edit_regions` for (the catalog entries with `editRegions` in
         * b4m-core/common/src/image/catalog.ts). The public models list has no flag for it.
         */
        val regionEditModels = listOf(
            GenerationModel("flux-3-image", "FLUX 3"),
            GenerationModel("flux-3-image-klein", "FLUX 3 Klein"),
        )
    }
}

/** A text-to-media request from the create bar. [params] holds only the values changed from the model defaults. */
data class GenerationRequest(
    val kind: GenerationKind,
    val prompt: String,
    val modelId: String,
    val params: GenerationParams = GenerationParams(),
    /** Video only: the attached images and what each is for. */
    val inputs: List<GenerationInput> = emptyList(),
)

/** A generation the server accepted: enough to find it again after a relaunch. [id] is the job id. */
@Serializable
data class GenerationHandle(
    val kind: GenerationKind,
    val id: String,
    val prompt: String,
    /** Epoch milliseconds. */
    val startedAt: Long,
    /** What it was made with, for "Use these settings". */
    val modelId: String? = null,
    val params: GenerationParams? = null,
)

/** Where a generation stands. The terminal phases never change again. */
sealed interface GenerationPhase {
    data object Queued : GenerationPhase

    /** [progress] is 0-1 when the provider reports it. */
    data class Running(val progress: Double?) : GenerationPhase

    data object Succeeded : GenerationPhase

    data class Failed(val failure: GenerationFailure) : GenerationPhase

    data object Cancelled : GenerationPhase

    val isTerminal: Boolean
        get() = this is Succeeded || this is Failed || this is Cancelled
}

/** Why a generation did not produce anything, from the server's error code. The app words each one. */
sealed interface GenerationFailure {
    data object InsufficientCredits : GenerationFailure
    data object SpendCapExceeded : GenerationFailure

    /** Refused by moderation or the provider's safety filter. */
    data object Blocked : GenerationFailure
    data object ModelUnavailable : GenerationFailure
    data class Other(val code: String?) : GenerationFailure

    companion object {
        fun from(code: String?): GenerationFailure = when (code) {
            "insufficient_credits" -> InsufficientCredits
            "spend_cap_exceeded" -> SpendCapExceeded
            "blocked", "content_blocked" -> Blocked
            "model_unavailable", "model_disabled" -> ModelUnavailable
            else -> Other(code)
        }
    }
}

/** A job's state, plus its output once it succeeded. */
data class GenerationStatus(
    val phase: GenerationPhase,
    /** Short-lived presigned URL of the output. */
    val resultUrl: String? = null,
    /** The output's Files entry, so a finished job opens in the media detail. */
    val resultFileId: String? = null,
)

/** Studio's generation routes, all public v1 contracts shared with apps/ios. */
interface StudioApi {
    suspend fun models(kind: GenerationKind): List<GenerationModel>

    /** One handle per job: an image request for several images starts several. */
    suspend fun generate(request: GenerationRequest, startedAt: Long): List<GenerationHandle>

    suspend fun editImage(request: ImageEditRequest, startedAt: Long): GenerationHandle

    suspend fun composeScene(request: SceneRequest, startedAt: Long): GenerationHandle

    suspend fun status(handle: GenerationHandle): GenerationStatus

    suspend fun cancel(handle: GenerationHandle)
}

/** A create the server refused before starting anything, with its `errorCode` when it sent one. */
class StudioRequestException(val status: Int, val code: String?, val serverMessage: String?) :
    Exception("Studio request refused with HTTP $status (${code ?: "no code"})") {
    val failure: GenerationFailure
        get() = GenerationFailure.from(code)
}
