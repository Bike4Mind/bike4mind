package com.bike4mind.kit.studio

import com.bike4mind.client.B4MClientJson
import com.bike4mind.kit.environment.ServerEnvironment
import com.bike4mind.kit.links.Route
import com.bike4mind.kit.media.MalformedMediaException
import com.bike4mind.kit.networking.ApiException
import io.ktor.client.HttpClient
import io.ktor.client.request.get
import io.ktor.client.request.post
import io.ktor.client.request.setBody
import io.ktor.client.statement.HttpResponse
import io.ktor.client.statement.bodyAsText
import io.ktor.http.ContentType
import io.ktor.http.contentType
import io.ktor.http.isSuccess
import kotlinx.serialization.KSerializer
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.SerializationException
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.add
import kotlinx.serialization.json.addJsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray
import kotlinx.serialization.json.putJsonObject

/**
 * Hand-written client for Studio's public v1 routes: the image, video and music model lists and jobs, and Scenes.
 * Twin of apps/ios B4MKit/Studio/StudioWire.swift, except that images list from `GET /api/v1/image-models` (which
 * also prices them). Keep in sync with b4m-core/common/src/schemas/imageModels.ts, imageJobs.ts, videoGenerations.ts,
 * musicGenerations.ts and sceneCompositions.ts; the request bodies there are strict, so only declared keys are sent.
 */
class StudioWire(private val environment: ServerEnvironment, private val http: HttpClient) : StudioApi {
    override suspend fun models(kind: GenerationKind): List<GenerationModel> = when (kind) {
        GenerationKind.IMAGE -> decode(http.get(environment.baseUrl + IMAGE_MODELS_PATH), WireImageModels.serializer())
            .models
            .filter { it.deprecationDate == null && it.modes?.generate?.takesPromptAlone == true }
            .map { GenerationModel(it.id, it.displayName ?: it.id, it.capabilities) }
        GenerationKind.SCENE -> emptyList()
        GenerationKind.VIDEO, GenerationKind.MUSIC -> {
            val path = if (kind == GenerationKind.VIDEO) VIDEO_MODELS_PATH else MUSIC_MODELS_PATH
            decode(http.get(environment.baseUrl + path), WireJobModels.serializer())
                .models
                .filter { it.deprecationDate == null }
                .map {
                    GenerationModel(
                        it.id,
                        it.displayName ?: it.id,
                        if (kind == GenerationKind.VIDEO) it.videoCapabilities else it.musicCapabilities,
                    )
                }
        }
    }

    override suspend fun generate(request: GenerationRequest, startedAt: Long): List<GenerationHandle> {
        val response = http.post(environment.baseUrl + jobsPath(request.kind)) {
            contentType(ContentType.Application.Json)
            setBody(body(request).toString())
        }
        if (!response.status.isSuccess()) throw refusal(response)
        val jobs = if (request.kind == GenerationKind.IMAGE) {
            decode(response, WireImageJobs.serializer()).data
        } else {
            listOf(decode(response, WireJob.serializer()))
        }
        if (jobs.isEmpty()) throw MalformedMediaException()
        return jobs.map { GenerationHandle(request.kind, it.id, request.prompt, startedAt, request.modelId, request.params) }
    }

    override suspend fun editImage(request: ImageEditRequest, startedAt: Long): GenerationHandle {
        val response = http.post(environment.baseUrl + jobsPath(GenerationKind.IMAGE)) {
            contentType(ContentType.Application.Json)
            setBody(editBody(request).toString())
        }
        if (!response.status.isSuccess()) throw refusal(response)
        val job = decode(response, WireImageJobs.serializer()).data.firstOrNull() ?: throw MalformedMediaException()
        return GenerationHandle(GenerationKind.IMAGE, job.id, request.summaryPrompt, startedAt, request.modelId)
    }

    override suspend fun composeScene(request: SceneRequest, startedAt: Long): GenerationHandle {
        val response = http.post(environment.baseUrl + jobsPath(GenerationKind.SCENE)) {
            contentType(ContentType.Application.Json)
            setBody(sceneBody(request).toString())
        }
        // A missing or unscanned input is a 404 with `input_file_not_found` and a message worth showing.
        if (!response.status.isSuccess()) throw refusal(response, REFUSAL_STATUSES + 404)
        return GenerationHandle(GenerationKind.SCENE, decode(response, WireJob.serializer()).id, request.label, startedAt)
    }

    override suspend fun status(handle: GenerationHandle): GenerationStatus {
        val response = http.get("${environment.baseUrl}${jobsPath(handle.kind)}/${safeId(handle.id)}")
        return decode(response, WireJob.serializer()).status
    }

    override suspend fun cancel(handle: GenerationHandle) {
        val response = http.post("${environment.baseUrl}${jobsPath(handle.kind)}/${safeId(handle.id)}/cancel")
        if (!response.status.isSuccess()) throw refusal(response)
    }

    private suspend fun refusal(response: HttpResponse, readsEnvelope: Set<Int> = REFUSAL_STATUSES): Exception {
        val status = response.status.value
        if (status !in readsEnvelope) return ApiException(status)
        val envelope = runCatching { B4MClientJson.decodeFromString(WireErrorEnvelope.serializer(), response.bodyAsText()) }.getOrNull()
        return StudioRequestException(status, envelope?.errorCode, envelope?.error)
    }

    private suspend fun <T> decode(response: HttpResponse, serializer: KSerializer<T>): T {
        if (!response.status.isSuccess()) throw ApiException(response.status.value)
        return try {
            B4MClientJson.decodeFromString(serializer, response.bodyAsText())
        } catch (malformed: SerializationException) {
            throw MalformedMediaException(malformed)
        } catch (malformed: IllegalArgumentException) {
            throw MalformedMediaException(malformed)
        }
    }

    companion object {
        const val IMAGE_MODELS_PATH = "/api/v1/image-models"
        const val VIDEO_MODELS_PATH = "/api/v1/video-models"
        const val MUSIC_MODELS_PATH = "/api/v1/music-models"

        /** `IMAGE_JOB_COUNT_MAX` (b4m-core/common/src/schemas/imageJobs.ts). */
        const val IMAGE_JOB_COUNT_MAX = 4

        private val REFUSAL_STATUSES = setOf(400, 402, 409, 422)

        fun jobsPath(kind: GenerationKind): String = when (kind) {
            GenerationKind.IMAGE -> "/api/v1/image-jobs"
            GenerationKind.VIDEO -> "/api/v1/video-generations"
            GenerationKind.MUSIC -> "/api/v1/music-generations"
            GenerationKind.SCENE -> "/api/v1/scene-compositions"
        }

        private fun safeId(id: String): String = if (Route.isValidId(id)) id else throw ApiException(404)

        /**
         * The create body. `organization_id: null` bills personal credits; leaving the key out bills the account's
         * home organization instead (`resolveBillingOrgId` in packages/server-utils/src/utils/orgAccess.ts).
         */
        fun body(request: GenerationRequest): JsonObject = buildJsonObject {
            val params = request.params
            put("model", request.modelId)
            put("prompt", request.prompt)
            when (request.kind) {
                GenerationKind.IMAGE -> {
                    put("mode", "generate")
                    params[ParamKey.SIZE]?.text?.let { put("size", it) }
                    params[ParamKey.QUALITY]?.text?.let { put("quality", it) }
                    params[ParamKey.SEED]?.number?.let { put("seed", it.toLong()) }
                    if (params[ParamKey.TRANSPARENT_BACKGROUND]?.flag == true) put("transparent_background", true)
                    params[ParamKey.COUNT]?.number?.let { put("count", it.toInt()) }
                }
                GenerationKind.VIDEO -> {
                    params[ParamKey.DURATION]?.number?.let { put("duration_seconds", it) }
                    params[ParamKey.ASPECT_RATIO]?.text?.let { put("aspect_ratio", it) }
                    params[ParamKey.RESOLUTION]?.text?.let { put("resolution", it) }
                    params[ParamKey.AUDIO]?.flag?.let { put("audio", it) }
                    // Omitted when empty, so the server infers text_to_video.
                    if (request.inputs.isNotEmpty()) {
                        putJsonArray("inputs") {
                            request.inputs.forEach { input ->
                                addJsonObject {
                                    put("file_id", input.fileId)
                                    put("role", input.role.wire)
                                }
                            }
                        }
                    }
                }
                GenerationKind.MUSIC -> {
                    // Music takes whole seconds only.
                    params[ParamKey.DURATION]?.number?.let { put("duration_seconds", Math.round(it)) }
                    val instrumental = params[ParamKey.INSTRUMENTAL]?.flag == true
                    if (instrumental) put("instrumental", true)
                    params[ParamKey.LYRICS]?.text?.takeIf { !instrumental && it.isNotEmpty() }?.let { put("lyrics", it) }
                }
                GenerationKind.SCENE -> throw IllegalArgumentException("A Scene is composed from files, not a prompt")
            }
            put("organization_id", JsonNull)
        }

        /** A region edit: the source image as `edit_source`, and one `edit_regions` entry per box. */
        fun editBody(request: ImageEditRequest): JsonObject = buildJsonObject {
            put("model", request.modelId)
            put("mode", "edit")
            put("prompt", request.summaryPrompt)
            putJsonArray("inputs") {
                addJsonObject {
                    put("role", "edit_source")
                    put("file_id", request.sourceFileId)
                }
            }
            putJsonArray("edit_regions") {
                request.regions.forEach { region ->
                    addJsonObject {
                        put("prompt", region.prompt.trim())
                        putJsonArray("bbox") { region.bbox.forEach { add(it) } }
                    }
                }
            }
            put("organization_id", JsonNull)
        }

        /**
         * A Scene (`CreateSceneCompositionBodySchema` in b4m-core/common/src/schemas/sceneCompositions.ts). Composing
         * is free, so there is no `organization_id`; unset fades and an unset cover or title are left out.
         */
        fun sceneBody(request: SceneRequest): JsonObject = buildJsonObject {
            put("video_file_id", request.videoFileId)
            put("audio_file_id", request.audioFileId)
            putJsonObject("audio") {
                put("fit", request.fit.wire)
                request.fadeInSeconds?.let { put("fade_in_seconds", it) }
                request.fadeOutSeconds?.let { put("fade_out_seconds", it) }
            }
            request.coverFileId?.let { put("cover_file_id", it) }
            request.title?.let { put("title", it) }
        }

        /**
         * `GENERATION_JOB_STATES` (b4m-core/common/src/types/entities/GenerationJobTypes.ts). A succeeded job whose
         * output is still being scanned is not finished: its URL arrives once the scan clears.
         */
        fun phase(state: String, progress: Double?, errorCode: String?, availability: String?): GenerationPhase = when (state) {
            "pending" -> GenerationPhase.Queued
            "running", "storing" -> GenerationPhase.Running(progress)
            "succeeded" -> when (availability) {
                "unavailable" -> GenerationPhase.Failed(GenerationFailure.Other("output_unavailable"))
                "pending_scan" -> GenerationPhase.Running(1.0)
                else -> GenerationPhase.Succeeded
            }
            "blocked" -> GenerationPhase.Failed(GenerationFailure.Blocked)
            "cancelled" -> GenerationPhase.Cancelled
            "failed" -> GenerationPhase.Failed(GenerationFailure.from(errorCode))
            else -> GenerationPhase.Running(progress)
        }
    }
}

@Serializable
private data class WireErrorEnvelope(val error: String? = null, val errorCode: String? = null)

@Serializable
private data class WireImageJobs(val data: List<WireJob>)

@Serializable
private data class WireJob(
    val id: String,
    val state: String,
    val progress: Double? = null,
    val error: Failure? = null,
    val output: Output? = null,
) {
    @Serializable
    data class Failure(val code: String? = null)

    @Serializable
    data class Output(val availability: String? = null, val url: String? = null, @SerialName("file_id") val fileId: String? = null)

    val status: GenerationStatus
        get() {
            val phase = StudioWire.phase(state, progress, error?.code, output?.availability)
            return if (phase == GenerationPhase.Succeeded) GenerationStatus(phase, output?.url, output?.fileId) else GenerationStatus(phase)
        }
}

@Serializable
private data class WireImageModels(val models: List<Model>) {
    @Serializable
    data class Model(
        val id: String,
        @SerialName("display_name") val displayName: String? = null,
        val modes: Modes? = null,
        val sizing: Sizing? = null,
        val qualities: List<String>? = null,
        @SerialName("transparent_background") val transparentBackground: Boolean? = null,
        val seed: Boolean? = null,
        @SerialName("credits_per_image") val creditsPerImage: Double? = null,
        @SerialName("deprecation_date") val deprecationDate: String? = null,
    ) {
        val capabilities: ModelCapabilities.Image
            get() {
                val sizes = sizing?.takeIf { it.kind in SIZE_TAKING_KINDS }?.presets.orEmpty()
                return ModelCapabilities.Image(
                    sizes = sizes,
                    defaultSize = if (sizes.isEmpty()) null else sizing?.defaultSize,
                    qualities = qualities.orEmpty(),
                    maxImages = (modes?.generate?.maxOutputs ?: 1).coerceIn(1, StudioWire.IMAGE_JOB_COUNT_MAX),
                    seed = seed ?: false,
                    transparentBackground = transparentBackground ?: false,
                    creditsPerImage = creditsPerImage,
                )
            }
    }

    @Serializable
    data class Modes(val generate: Mode? = null)

    @Serializable
    data class Mode(
        @SerialName("input_roles") val inputRoles: List<InputRole>? = null,
        @SerialName("max_outputs") val maxOutputs: Int? = null,
    ) {
        /** The create bar sends no input images, so a model that requires one is left out. */
        val takesPromptAlone: Boolean get() = inputRoles.orEmpty().none { it.required == true }
    }

    @Serializable
    data class InputRole(val role: String, val required: Boolean? = null, val max: Int? = null)

    @Serializable
    data class Sizing(val kind: String, val presets: List<String>? = null, @SerialName("default_size") val defaultSize: String? = null)

    companion object {
        val SIZE_TAKING_KINDS = setOf("presets", "constrained", "dimensions")
    }
}

/** `GET /api/v1/video-models` and `/music-models`. Every capability is optional, so a server change means fewer controls. */
@Serializable
private data class WireJobModels(val models: List<Model>) {
    @Serializable
    data class Duration(
        val kind: String? = null,
        val control: String? = null,
        val min: Double? = null,
        val max: Double? = null,
        val step: Double? = null,
        val values: List<Double>? = null,
        val default: Double? = null,
        val seconds: Double? = null,
    )

    @Serializable
    data class Defaults(
        @SerialName("duration_seconds") val durationSeconds: Double? = null,
        @SerialName("aspect_ratio") val aspectRatio: String? = null,
        val resolution: String? = null,
    )

    @Serializable
    data class Lyrics(@SerialName("max_chars") val maxChars: Int? = null)

    @Serializable
    data class Pricing(val unit: String, val credits: Double)

    @Serializable
    data class Model(
        val id: String,
        @SerialName("display_name") val displayName: String? = null,
        val modes: List<String>? = null,
        @SerialName("deprecation_date") val deprecationDate: String? = null,
        @SerialName("input_roles") val inputRoles: List<WireImageModels.InputRole>? = null,
        val duration: Duration? = null,
        @SerialName("aspect_ratios") val aspectRatios: List<String>? = null,
        val resolutions: List<String>? = null,
        val defaults: Defaults? = null,
        val audio: String? = null,
        @SerialName("credits_per_second") val creditsPerSecond: Map<String, Double>? = null,
        val vocals: String? = null,
        val lyrics: Lyrics? = null,
        val pricing: Pricing? = null,
    ) {
        val videoCapabilities: ModelCapabilities.Video
            get() = ModelCapabilities.Video(
                modes = modes ?: listOf("text_to_video"),
                inputRoles = inputRoles.orEmpty().mapNotNull { role -> role.max?.let { role.role to it } }.distinctBy { it.first }.toMap(),
                duration = videoDuration,
                aspectRatios = aspectRatios.orEmpty(),
                resolutions = resolutions.orEmpty(),
                defaultDuration = defaults?.durationSeconds,
                defaultAspectRatio = defaults?.aspectRatio,
                defaultResolution = defaults?.resolution,
                audio = AudioSupport.fromWire(audio),
                creditsPerSecond = creditsPerSecond,
            )

        private val videoDuration: DurationRule?
            get() {
                val duration = duration ?: return null
                return when (duration.kind) {
                    "range" -> if (duration.min != null && duration.max != null) DurationRule.Range(duration.min, duration.max, duration.step ?: 1.0) else null
                    "discrete" -> duration.values?.takeIf { it.isNotEmpty() }?.let(DurationRule::Discrete)
                    else -> null
                }
            }

        val musicCapabilities: ModelCapabilities.Music
            get() = ModelCapabilities.Music(
                vocals = vocals != "never",
                lyricsMaxChars = lyrics?.maxChars,
                duration = musicDuration,
                pricing = pricing?.let { price ->
                    when (price.unit) {
                        "per_song" -> MusicPricing(perSecond = false, credits = price.credits)
                        "per_second" -> MusicPricing(perSecond = true, credits = price.credits)
                        else -> null
                    }
                },
            )

        private val musicDuration: MusicDuration?
            get() {
                val duration = duration ?: return null
                return when (duration.control) {
                    "exact", "approximate" -> if (duration.min != null && duration.max != null) {
                        MusicDuration.Adjustable(
                            duration.min.toInt(),
                            duration.max.toInt(),
                            (duration.default ?: duration.min).toInt(),
                            exact = duration.control == "exact",
                        )
                    } else {
                        null
                    }
                    "fixed" -> duration.seconds?.let { MusicDuration.Fixed(it.toInt()) }
                    else -> null
                }
            }
    }
}
