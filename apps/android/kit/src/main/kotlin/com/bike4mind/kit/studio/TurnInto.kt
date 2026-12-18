package com.bike4mind.kit.studio

import com.bike4mind.kit.media.MediaItem
import com.bike4mind.kit.media.MediaKind

/**
 * What a source image is for in a video request: the roles of `VIDEO_INPUT_ROLES`
 * (b4m-core/common/src/video/types.ts). The app words each one.
 */
enum class VideoInputRole(val wire: String) {
    FIRST_FRAME("first_frame"),
    LAST_FRAME("last_frame"),
    REFERENCE("reference"),
    STYLE("style"),
}

/** An image attached to the create bar, with the role it plays in the request. */
data class StudioInput(val role: VideoInputRole, val item: MediaItem) {
    val id: String get() = "${role.wire}:${item.id}"
}

/** One attachment as the request carries it: a Files entry id and the role it plays. */
data class GenerationInput(val role: VideoInputRole, val fileId: String)

/**
 * What "Turn into..." or a photo hands the create bar: a kind, a prompt and the attached images. Everything stays
 * editable once applied. Twin of apps/ios StudioSeed (B4MKit/Studio/TurnInto.swift).
 */
data class StudioSeed(val kind: GenerationKind, val prompt: String, val inputs: List<StudioInput>)

/** A "Turn into..." target for a finished image. Video and music targets come with Scenes. */
enum class TurnIntoAction {
    /** The image is the video's first frame. */
    ANIMATE,

    /** The image is the last frame; a start frame already attached is kept. */
    ARRIVE_AT,

    /** The image is the first frame and another gallery image the last. */
    MORPH,
}

object TurnInto {
    /** The actions a finished item offers. */
    fun actions(item: MediaItem): List<TurnIntoAction> =
        if (item.kind == MediaKind.IMAGE) TurnIntoAction.entries else emptyList()

    /**
     * The seed for an action on [item]. [current] is what the bar already holds: "Arrive at" keeps an attached start
     * frame, and every action keeps reference and style images while replacing the frames. Null when the action does
     * not apply (not an image, or Morph without a second, different image).
     */
    fun seed(action: TurnIntoAction, item: MediaItem, secondImage: MediaItem? = null, current: List<StudioInput> = emptyList()): StudioSeed? {
        if (item.kind != MediaKind.IMAGE) return null
        val prompt = item.prompt.orEmpty()
        val kept = current.filter { it.role == VideoInputRole.REFERENCE || it.role == VideoInputRole.STYLE }
        val inputs = when (action) {
            TurnIntoAction.ANIMATE -> listOf(StudioInput(VideoInputRole.FIRST_FRAME, item))
            TurnIntoAction.ARRIVE_AT ->
                current.filter { it.role == VideoInputRole.FIRST_FRAME && it.item.id != item.id } + StudioInput(VideoInputRole.LAST_FRAME, item)
            TurnIntoAction.MORPH -> {
                if (secondImage == null || secondImage.kind != MediaKind.IMAGE || secondImage.id == item.id) return null
                listOf(StudioInput(VideoInputRole.FIRST_FRAME, item), StudioInput(VideoInputRole.LAST_FRAME, secondImage))
            }
        }
        return StudioSeed(GenerationKind.VIDEO, prompt, inputs + kept)
    }
}

/** Why the attached images cannot be sent yet. */
enum class InputIssue {
    /** A video from images needs one to begin from. */
    NEEDS_START_FRAME,

    /** No video model takes this combination of roles and counts. */
    NO_MODEL,
}

internal object VideoInputs {
    /** Text-to-video models while nothing is attached; otherwise image-to-video models that take every attached role. */
    fun accepts(model: GenerationModel, inputs: List<StudioInput>): Boolean {
        val capabilities = model.capabilities as? ModelCapabilities.Video ?: return inputs.isEmpty()
        if (inputs.isEmpty()) return "text_to_video" in capabilities.modes
        if ("image_to_video" !in capabilities.modes) return false
        return VideoInputRole.entries.all { role ->
            val count = inputs.count { it.role == role }
            count == 0 || (capabilities.inputRoles[role.wire] ?: 0) >= count
        }
    }
}
