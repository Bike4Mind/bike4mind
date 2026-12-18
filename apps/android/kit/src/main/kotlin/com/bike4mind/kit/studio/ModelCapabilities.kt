package com.bike4mind.kit.studio

/**
 * What one model accepts, as the public v1 model lists advertise it: `GET /api/v1/image-models`
 * (b4m-core/common/src/schemas/imageModels.ts), `GET /api/v1/video-models` and `GET /api/v1/music-models`. Those
 * read the same catalogs the web Studio forms and the server's validation use, so a control built from them offers
 * only values the server accepts. Twin of apps/ios B4MKit/Studio/ModelCapabilities.swift.
 */
sealed interface ModelCapabilities {
    data class Image(
        /** Accepted `size` values; empty when the model takes no `size`. */
        val sizes: List<String> = emptyList(),
        val defaultSize: String? = null,
        val qualities: List<String> = emptyList(),
        val maxImages: Int = 1,
        val seed: Boolean = false,
        val transparentBackground: Boolean = false,
        /** One image at the default quality and size; null when unpriced. */
        val creditsPerImage: Double? = null,
    ) : ModelCapabilities

    data class Video(
        val modes: List<String> = listOf("text_to_video"),
        /** The `inputs[]` roles the model takes ([VideoInputRole.wire]) and the most of each one request may carry. */
        val inputRoles: Map<String, Int> = emptyMap(),
        val duration: DurationRule? = null,
        val aspectRatios: List<String> = emptyList(),
        val resolutions: List<String> = emptyList(),
        val defaultDuration: Double? = null,
        val defaultAspectRatio: String? = null,
        val defaultResolution: String? = null,
        val audio: AudioSupport = AudioSupport.NONE,
        /** Credits per second of output by resolution; null when priced per clip. */
        val creditsPerSecond: Map<String, Double>? = null,
    ) : ModelCapabilities

    data class Music(
        /** False when the model only makes instrumentals. */
        val vocals: Boolean = true,
        /** Most lyric characters accepted; null when the model takes no lyrics. */
        val lyricsMaxChars: Int? = null,
        val duration: MusicDuration? = null,
        val pricing: MusicPricing? = null,
    ) : ModelCapabilities
}

/** A video duration control: any multiple of [Range.step] within the bounds, or one of a fixed set. */
sealed interface DurationRule {
    data class Range(val min: Double, val max: Double, val step: Double) : DurationRule
    data class Discrete(val values: List<Double>) : DurationRule
}

enum class AudioSupport(val wire: String) {
    ALWAYS("always"),
    OPTIONAL("optional"),
    NONE("none"),
    ;

    companion object {
        fun fromWire(value: String?): AudioSupport = entries.firstOrNull { it.wire == value } ?: NONE
    }
}

sealed interface MusicDuration {
    /** [exact] is false for models that treat the length as a target they may miss by a few seconds. */
    data class Adjustable(val min: Int, val max: Int, val defaultSeconds: Int, val exact: Boolean) : MusicDuration
    data class Fixed(val seconds: Int) : MusicDuration
}

data class MusicPricing(val perSecond: Boolean, val credits: Double)
