package com.bike4mind.kit.studio

import kotlin.math.abs
import kotlin.math.ceil
import kotlin.math.roundToLong
import kotlinx.serialization.KSerializer
import kotlinx.serialization.Serializable
import kotlinx.serialization.descriptors.SerialDescriptor
import kotlinx.serialization.encoding.Decoder
import kotlinx.serialization.encoding.Encoder
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.doubleOrNull

/**
 * A parameter the settings sheet can set. The name is a stable id for persistence, not the wire name: StudioWire
 * maps each key onto its route's body. Twin of apps/ios B4MKit/Studio/GenerationParams.swift.
 */
@Serializable
enum class ParamKey {
    SIZE,
    QUALITY,
    COUNT,
    SEED,
    TRANSPARENT_BACKGROUND,
    ASPECT_RATIO,
    DURATION,
    RESOLUTION,
    AUDIO,
    INSTRUMENTAL,
    LYRICS,
}

@Serializable(with = ParamValueSerializer::class)
sealed interface ParamValue {
    data class Text(override val text: String) : ParamValue
    data class Number(override val number: Double) : ParamValue
    data class Flag(override val flag: Boolean) : ParamValue

    val text: String? get() = null
    val number: Double? get() = null
    val flag: Boolean? get() = null
}

/** Stored as the bare JSON value, so a persisted handle reads like the iOS one. */
internal object ParamValueSerializer : KSerializer<ParamValue> {
    override val descriptor: SerialDescriptor = JsonPrimitive.serializer().descriptor

    override fun serialize(encoder: Encoder, value: ParamValue) {
        val primitive = when (value) {
            is ParamValue.Text -> JsonPrimitive(value.text)
            is ParamValue.Number -> JsonPrimitive(value.number)
            is ParamValue.Flag -> JsonPrimitive(value.flag)
        }
        encoder.encodeSerializableValue(JsonPrimitive.serializer(), primitive)
    }

    override fun deserialize(decoder: Decoder): ParamValue {
        val primitive = decoder.decodeSerializableValue(JsonPrimitive.serializer())
        if (primitive.isString) return ParamValue.Text(primitive.content)
        primitive.booleanOrNull?.let { return ParamValue.Flag(it) }
        return ParamValue.Number(primitive.doubleOrNull ?: throw IllegalArgumentException("Not a parameter value"))
    }
}

/** One control in the settings sheet, derived from a model's capabilities. The sheet draws by [kind], never by model. */
data class ParamControl(
    val key: ParamKey,
    val kind: Kind,
    /** What the model uses when the value is left alone; null when the model or provider decides. */
    val defaultValue: ParamValue?,
) {
    sealed interface Kind {
        data class Choice(val options: List<ParamValue>) : Kind

        /** Whole steps between the bounds, inclusive. */
        data class Range(val min: Double, val max: Double, val step: Double) : Kind
        data object Toggle : Kind

        /** A non-negative integer the person types or rolls. */
        data object Seed : Kind
        data class Text(val maxCharacters: Int) : Kind
    }

    fun accepts(value: ParamValue): Boolean = when (kind) {
        is Kind.Choice -> value in kind.options
        is Kind.Range -> value.number?.let { number ->
            if (number < kind.min || number > kind.max) return@let false
            val steps = (number - kind.min) / kind.step
            abs(steps - steps.roundToLong()) < 0.0001
        } ?: false
        Kind.Toggle -> value is ParamValue.Flag
        Kind.Seed -> value.number?.let { it >= 0 && it <= MAXIMUM_SEED && it == it.roundToLong().toDouble() } ?: false
        is Kind.Text -> value.text?.let { it.length <= kind.maxCharacters } ?: false
    }

    companion object {
        /** The largest seed the providers take (an unsigned 32-bit integer). */
        const val MAXIMUM_SEED = 4_294_967_295.0
    }
}

/**
 * The values the person changed from the model defaults. Only these are sent, so the server and provider keep
 * deciding everything left alone, exactly as on the web.
 */
@Serializable
data class GenerationParams(val values: Map<ParamKey, ParamValue> = emptyMap()) {
    operator fun get(key: ParamKey): ParamValue? = values[key]

    val isEmpty: Boolean get() = values.isEmpty()

    /** The value a control shows: the person's choice, else the model default. */
    fun valueFor(control: ParamControl): ParamValue? = values[control.key] ?: control.defaultValue

    /** Sets a value, or clears it when it equals the default so the summary stays honest. */
    fun with(control: ParamControl, value: ParamValue?): GenerationParams =
        if (value == null || value == control.defaultValue) without(control.key) else copy(values = values + (control.key to value))

    fun without(key: ParamKey): GenerationParams = copy(values = values - key)

    /** The values another model also takes, plus the keys that had to go. */
    fun carriedTo(capabilities: ModelCapabilities?): Pair<GenerationParams, List<ParamKey>> {
        val controls = ParamControls.forCapabilities(capabilities, this)
        val kept = mutableMapOf<ParamKey, ParamValue>()
        val dropped = mutableListOf<ParamKey>()
        for (key in ParamKey.entries) {
            val value = values[key] ?: continue
            val control = controls.firstOrNull { it.key == key }
            if (control != null && control.accepts(value)) {
                if (value != control.defaultValue) kept[key] = value
            } else {
                dropped += key
            }
        }
        return GenerationParams(kept) to dropped
    }
}

/** Builds the sheet's controls from capabilities, in display order. Mirrors apps/ios ParamControls. */
object ParamControls {
    fun forCapabilities(capabilities: ModelCapabilities?, params: GenerationParams): List<ParamControl> = when (capabilities) {
        is ModelCapabilities.Image -> image(capabilities)
        is ModelCapabilities.Video -> video(capabilities)
        is ModelCapabilities.Music -> music(capabilities, instrumental = params[ParamKey.INSTRUMENTAL]?.flag ?: false)
        null -> emptyList()
    }

    private fun image(image: ModelCapabilities.Image): List<ParamControl> = buildList {
        if (image.sizes.isNotEmpty()) {
            add(ParamControl(ParamKey.SIZE, ParamControl.Kind.Choice(image.sizes.map(ParamValue::Text)), image.defaultSize?.let(ParamValue::Text)))
        }
        if (image.qualities.isNotEmpty()) {
            add(ParamControl(ParamKey.QUALITY, ParamControl.Kind.Choice(image.qualities.map(ParamValue::Text)), null))
        }
        if (image.maxImages > 1) {
            add(ParamControl(ParamKey.COUNT, ParamControl.Kind.Range(1.0, image.maxImages.toDouble(), 1.0), ParamValue.Number(1.0)))
        }
        if (image.transparentBackground) {
            add(ParamControl(ParamKey.TRANSPARENT_BACKGROUND, ParamControl.Kind.Toggle, ParamValue.Flag(false)))
        }
        if (image.seed) add(ParamControl(ParamKey.SEED, ParamControl.Kind.Seed, null))
    }

    private fun video(video: ModelCapabilities.Video): List<ParamControl> = buildList {
        if (video.aspectRatios.isNotEmpty()) {
            add(ParamControl(ParamKey.ASPECT_RATIO, ParamControl.Kind.Choice(video.aspectRatios.map(ParamValue::Text)), video.defaultAspectRatio?.let(ParamValue::Text)))
        }
        val defaultDuration = video.defaultDuration?.let(ParamValue::Number)
        when (val rule = video.duration) {
            is DurationRule.Range -> add(ParamControl(ParamKey.DURATION, ParamControl.Kind.Range(rule.min, rule.max, rule.step), defaultDuration))
            is DurationRule.Discrete -> add(ParamControl(ParamKey.DURATION, ParamControl.Kind.Choice(rule.values.map(ParamValue::Number)), defaultDuration))
            null -> Unit
        }
        if (video.resolutions.isNotEmpty()) {
            add(ParamControl(ParamKey.RESOLUTION, ParamControl.Kind.Choice(video.resolutions.map(ParamValue::Text)), video.defaultResolution?.let(ParamValue::Text)))
        }
        if (video.audio == AudioSupport.OPTIONAL) {
            // The provider picks when audio is left alone, so there is no default to show.
            add(ParamControl(ParamKey.AUDIO, ParamControl.Kind.Choice(listOf(ParamValue.Flag(true), ParamValue.Flag(false))), null))
        }
    }

    private fun music(music: ModelCapabilities.Music, instrumental: Boolean): List<ParamControl> = buildList {
        val duration = music.duration
        if (duration is MusicDuration.Adjustable) {
            add(
                ParamControl(
                    ParamKey.DURATION,
                    ParamControl.Kind.Range(duration.min.toDouble(), duration.max.toDouble(), 1.0),
                    ParamValue.Number(duration.defaultSeconds.toDouble()),
                ),
            )
        }
        if (music.vocals) {
            add(ParamControl(ParamKey.INSTRUMENTAL, ParamControl.Kind.Toggle, ParamValue.Flag(false)))
            // The server refuses lyrics on an instrumental (`lyrics_with_instrumental`).
            val maxCharacters = music.lyricsMaxChars
            if (maxCharacters != null && !instrumental) add(ParamControl(ParamKey.LYRICS, ParamControl.Kind.Text(maxCharacters), null))
        }
    }
}

/** The credits a generation should cost, from the pricing the model lists advertise; null when they carry none. */
object CreditEstimate {
    fun credits(capabilities: ModelCapabilities?, params: GenerationParams): Int? = when (capabilities) {
        is ModelCapabilities.Image -> {
            // The listed price holds only at the default size and quality.
            val perImage = capabilities.creditsPerImage
            if (perImage == null || params[ParamKey.SIZE] != null || params[ParamKey.QUALITY] != null) {
                null
            } else {
                ceil(perImage * (params[ParamKey.COUNT]?.number ?: 1.0)).toInt()
            }
        }
        is ModelCapabilities.Video -> {
            val rates = capabilities.creditsPerSecond
            val resolution = params[ParamKey.RESOLUTION]?.text ?: capabilities.defaultResolution ?: capabilities.resolutions.firstOrNull()
            val rate = resolution?.let { rates?.get(it) }
            val seconds = params[ParamKey.DURATION]?.number ?: capabilities.defaultDuration
            if (rate == null || seconds == null) null else ceil(rate * seconds).toInt()
        }
        is ModelCapabilities.Music -> {
            val pricing = capabilities.pricing
            when {
                pricing == null -> null
                !pricing.perSecond -> ceil(pricing.credits).toInt()
                else -> {
                    val seconds = when (val duration = capabilities.duration) {
                        is MusicDuration.Adjustable -> params[ParamKey.DURATION]?.number ?: duration.defaultSeconds.toDouble()
                        is MusicDuration.Fixed -> duration.seconds.toDouble()
                        null -> null
                    }
                    seconds?.let { ceil(pricing.credits * it).toInt() }
                }
            }
        }
        null -> null
    }
}
