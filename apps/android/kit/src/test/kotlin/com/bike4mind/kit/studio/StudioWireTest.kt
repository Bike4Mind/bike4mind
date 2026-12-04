package com.bike4mind.kit.studio

import com.bike4mind.kit.environment.ServerEnvironment
import com.bike4mind.kit.networking.ApiException
import io.ktor.client.HttpClient
import io.ktor.client.engine.mock.MockEngine
import io.ktor.client.engine.mock.respond
import io.ktor.client.request.HttpRequestData
import io.ktor.http.HttpStatusCode
import io.ktor.http.content.TextContent
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.double
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive

class StudioWireTest {
    private val environment = ServerEnvironment.Custom("https://staging.example.test")

    private fun wire(body: String, status: HttpStatusCode = HttpStatusCode.OK, onRequest: (HttpRequestData) -> Unit = {}) =
        StudioWire(environment, HttpClient(MockEngine { request -> onRequest(request); respond(body, status) }))

    @Test
    fun imageModelsKeepThePromptOnlyOnesAndReadTheirControls() = runTest {
        var path: String? = null
        val models = wire(IMAGE_MODELS) { path = it.url.encodedPath }.models(GenerationKind.IMAGE)

        assertEquals("/api/v1/image-models", path)
        assertEquals(listOf("gpt-image-2", "flux-3-image"), models.map { it.id }, "deprecated and input-only models are left out")
        val gpt = models[0].capabilities as ModelCapabilities.Image
        assertEquals(listOf("1024x1024", "1536x1024"), gpt.sizes)
        assertEquals("1024x1024", gpt.defaultSize)
        assertEquals(listOf("low", "medium", "high"), gpt.qualities)
        assertEquals(4, gpt.maxImages, "capped at the job count maximum")
        assertTrue(gpt.transparentBackground)
        assertEquals(6.0, gpt.creditsPerImage)
        val flux = models[1].capabilities as ModelCapabilities.Image
        assertEquals(emptyList(), flux.sizes, "an aspect-ratio model takes no size")
        assertNull(flux.defaultSize)
        assertEquals("FLUX 3", models[1].name)
    }

    @Test
    fun videoModelsReadDurationsDefaultsAndPrices() = runTest {
        val models = wire(VIDEO_MODELS).models(GenerationKind.VIDEO)

        assertEquals(listOf("veo-4", "kling-3"), models.map { it.id })
        val veo = models[0].capabilities as ModelCapabilities.Video
        assertEquals(DurationRule.Discrete(listOf(4.0, 8.0)), veo.duration)
        assertEquals(8.0, veo.defaultDuration)
        assertEquals("16:9", veo.defaultAspectRatio)
        assertEquals(AudioSupport.OPTIONAL, veo.audio)
        assertEquals(mapOf("720p" to 10.0, "1080p" to 20.0), veo.creditsPerSecond)
        val kling = models[1].capabilities as ModelCapabilities.Video
        assertEquals(DurationRule.Range(3.0, 10.0, 1.0), kling.duration)
        assertEquals(AudioSupport.NONE, kling.audio, "an unknown audio value reads as none")
        assertEquals(mapOf("first_frame" to 1), veo.inputRoles)
        assertEquals(emptyMap(), kling.inputRoles)
    }

    @Test
    fun musicModelsReadVocalsLyricsAndPricing() = runTest {
        val models = wire(MUSIC_MODELS).models(GenerationKind.MUSIC)

        val song = models[0].capabilities as ModelCapabilities.Music
        assertTrue(song.vocals)
        assertEquals(3000, song.lyricsMaxChars)
        assertEquals(MusicDuration.Adjustable(3, 300, 60, exact = true), song.duration)
        assertEquals(MusicPricing(perSecond = true, credits = 0.5), song.pricing)
        val loop = models[1].capabilities as ModelCapabilities.Music
        assertEquals(false, loop.vocals)
        assertEquals(MusicDuration.Fixed(30), loop.duration)
        assertEquals(MusicPricing(perSecond = false, credits = 40.0), loop.pricing)
    }

    @Test
    fun anImageBodySendsOnlyChangedValuesAndBillsPersonalCredits() {
        val params = GenerationParams(
            mapOf(ParamKey.SEED to ParamValue.Number(42.0), ParamKey.COUNT to ParamValue.Number(2.0), ParamKey.TRANSPARENT_BACKGROUND to ParamValue.Flag(false)),
        )
        val body = StudioWire.body(GenerationRequest(GenerationKind.IMAGE, "a fox", "gpt-image-2", params))

        assertEquals(setOf("model", "prompt", "mode", "seed", "count", "organization_id"), body.keys)
        assertEquals(JsonPrimitive("generate"), body["mode"])
        assertEquals(JsonPrimitive(42L), body["seed"])
        assertEquals(JsonPrimitive(2), body["count"])
        assertEquals(JsonNull, body["organization_id"], "null bills personal credits; a missing key bills the home org")
    }

    @Test
    fun aRegionEditSendsTheSourceAndOneEntryPerBoxInBflOrder() {
        val regions = listOf(
            EditRegion("r1", Box(0.1f, 0.2f, 0.5f, 0.6f), " a hat "),
            EditRegion("r2", Box(0.5f, 0.5f, 0.75f, 1f), "a scarf"),
        )
        val body = StudioWire.editBody(ImageEditRequest("6560f1c2a1b2c3d4e5f60718", "flux-3-image", regions))

        assertEquals(setOf("model", "mode", "prompt", "inputs", "edit_regions", "organization_id"), body.keys)
        assertEquals(JsonPrimitive("edit"), body["mode"])
        assertEquals(JsonPrimitive("a hat; a scarf"), body["prompt"])
        val input = body["inputs"]!!.jsonArray.single().jsonObject
        assertEquals(JsonPrimitive("edit_source"), input["role"])
        assertEquals(JsonPrimitive("6560f1c2a1b2c3d4e5f60718"), input["file_id"])
        val first = body["edit_regions"]!!.jsonArray.first().jsonObject
        assertEquals(JsonPrimitive("a hat"), first["prompt"])
        // [y_min, x_min, y_max, x_max]
        assertEquals(listOf(0.2, 0.1, 0.6, 0.5), first["bbox"]!!.jsonArray.map { it.jsonPrimitive.double }.map { Math.round(it * 1000) / 1000.0 })
        assertEquals(JsonNull, body["organization_id"])
    }

    @Test
    fun aRegionEditReturnsItsJobUnderTheSummaryPrompt() = runTest {
        var path: String? = null
        val request = ImageEditRequest("f1", "flux-3-image", listOf(EditRegion("r1", Box(0f, 0f, 0.5f, 0.5f), "a hat")))
        val handle = wire("""{"data":[{"id":"j9","state":"pending"}]}""", HttpStatusCode.Accepted) { path = it.url.encodedPath }
            .editImage(request, startedAt = 7)

        assertEquals("/api/v1/image-jobs", path)
        assertEquals(GenerationHandle(GenerationKind.IMAGE, "j9", "a hat", 7, "flux-3-image"), handle)
    }

    @Test
    fun aMusicBodyRoundsTheLengthAndDropsLyricsFromAnInstrumental() {
        val params = GenerationParams(
            mapOf(
                ParamKey.DURATION to ParamValue.Number(61.6),
                ParamKey.INSTRUMENTAL to ParamValue.Flag(true),
                ParamKey.LYRICS to ParamValue.Text("la la"),
            ),
        )
        val body = StudioWire.body(GenerationRequest(GenerationKind.MUSIC, "a waltz", "song-1", params))

        assertEquals(JsonPrimitive(62L), body["duration_seconds"])
        assertEquals(JsonPrimitive(true), body["instrumental"])
        assertNull(body["lyrics"])
        assertNull(body["mode"], "only images take a mode")
    }

    @Test
    fun aVideoBodyNamesItsOwnKeys() {
        val params = GenerationParams(
            mapOf(ParamKey.ASPECT_RATIO to ParamValue.Text("9:16"), ParamKey.DURATION to ParamValue.Number(4.0), ParamKey.AUDIO to ParamValue.Flag(false)),
        )
        val body = StudioWire.body(GenerationRequest(GenerationKind.VIDEO, "waves", "veo-4", params))

        assertEquals(setOf("model", "prompt", "aspect_ratio", "duration_seconds", "audio", "organization_id"), body.keys)
    }

    @Test
    fun aVideoBodyCarriesItsImagesWithTheirRoles() {
        val inputs = listOf(GenerationInput(VideoInputRole.FIRST_FRAME, "f1"), GenerationInput(VideoInputRole.LAST_FRAME, "f2"))
        val body = StudioWire.body(GenerationRequest(GenerationKind.VIDEO, "waves", "veo-4", inputs = inputs))

        assertEquals(
            """[{"file_id":"f1","role":"first_frame"},{"file_id":"f2","role":"last_frame"}]""",
            body["inputs"].toString(),
        )
        assertEquals(null, StudioWire.body(GenerationRequest(GenerationKind.VIDEO, "waves", "veo-4"))["inputs"], "omitted with no images")
    }

    @Test
    fun anImageRequestForSeveralImagesStartsOneHandlePerJob() = runTest {
        var path: String? = null
        var sent: String? = null
        val handles = wire("""{"data":[{"id":"j1","state":"pending"},{"id":"j2","state":"pending"}]}""", HttpStatusCode.Accepted) {
            path = it.url.encodedPath
            sent = (it.body as TextContent).text
        }.generate(GenerationRequest(GenerationKind.IMAGE, "a fox", "gpt-image-2"), startedAt = 1_000)

        assertEquals("/api/v1/image-jobs", path)
        assertTrue(sent!!.contains("\"organization_id\":null"))
        assertEquals(listOf("j1", "j2"), handles.map { it.id })
        assertEquals(GenerationHandle(GenerationKind.IMAGE, "j1", "a fox", 1_000, "gpt-image-2", GenerationParams()), handles[0])
    }

    @Test
    fun aRefusalCarriesTheServerCode() = runTest {
        val refusal = assertFailsWith<StudioRequestException> {
            wire("""{"error":"Not enough credits","errorCode":"insufficient_credits"}""", HttpStatusCode.PaymentRequired)
                .generate(GenerationRequest(GenerationKind.VIDEO, "waves", "veo-4"), startedAt = 0)
        }
        assertEquals(GenerationFailure.InsufficientCredits, refusal.failure)
        assertEquals("Not enough credits", refusal.serverMessage)

        val server = assertFailsWith<ApiException> {
            wire("oops", HttpStatusCode.BadGateway).generate(GenerationRequest(GenerationKind.MUSIC, "a waltz", "song-1"), startedAt = 0)
        }
        assertEquals(502, server.status)
    }

    @Test
    fun aSucceededJobStillScanningIsNotFinished() = runTest {
        val handle = GenerationHandle(GenerationKind.VIDEO, "j1", "waves", 0)
        val scanning = wire("""{"id":"j1","state":"succeeded","output":{"availability":"pending_scan"}}""").status(handle)
        assertEquals(GenerationPhase.Running(1.0), scanning.phase)

        var path: String? = null
        val ready = wire("""{"id":"j1","state":"succeeded","output":{"availability":"ready","url":"https://cdn.example.test/v.mp4","file_id":"f1"}}""") {
            path = it.url.encodedPath
        }.status(handle)
        assertEquals("/api/v1/video-generations/j1", path)
        assertEquals(GenerationStatus(GenerationPhase.Succeeded, "https://cdn.example.test/v.mp4", "f1"), ready)
    }

    @Test
    fun jobStatesMapToPhases() {
        assertEquals(GenerationPhase.Queued, StudioWire.phase("pending", null, null, null))
        assertEquals(GenerationPhase.Running(0.4), StudioWire.phase("storing", 0.4, null, null))
        assertEquals(GenerationPhase.Failed(GenerationFailure.Blocked), StudioWire.phase("blocked", null, null, null))
        assertEquals(GenerationPhase.Failed(GenerationFailure.SpendCapExceeded), StudioWire.phase("failed", null, "spend_cap_exceeded", null))
        assertEquals(GenerationPhase.Failed(GenerationFailure.Other("output_unavailable")), StudioWire.phase("succeeded", null, null, "unavailable"))
        assertEquals(GenerationPhase.Cancelled, StudioWire.phase("cancelled", null, null, null))
    }

    @Test
    fun aMalformedJobIdNeverReachesTheUrl() = runTest {
        var called = false
        val missing = assertFailsWith<ApiException> {
            wire("{}") { called = true }.status(GenerationHandle(GenerationKind.IMAGE, "../users", "x", 0))
        }
        assertEquals(404, missing.status)
        assertEquals(false, called)
    }

    @Test
    fun handlesRoundTripThroughJson() {
        val handle = GenerationHandle(
            GenerationKind.MUSIC,
            "j1",
            "a waltz",
            5,
            "song-1",
            GenerationParams(mapOf(ParamKey.DURATION to ParamValue.Number(30.0), ParamKey.INSTRUMENTAL to ParamValue.Flag(true), ParamKey.LYRICS to ParamValue.Text("la"))),
        )
        val json = kotlinx.serialization.json.Json.encodeToString(GenerationHandle.serializer(), handle)
        assertEquals(handle, kotlinx.serialization.json.Json.decodeFromString(GenerationHandle.serializer(), json))
        assertTrue(kotlinx.serialization.json.Json.parseToJsonElement(json) is JsonObject)
    }

    private companion object {
        // Shaped like ListImageModelsResponseSchema (b4m-core/common/src/schemas/imageModels.ts).
        const val IMAGE_MODELS = """{"models":[
          {"id":"gpt-image-2","object":"image_model","display_name":"GPT Image 2","provider":"openai",
           "modes":{"generate":{"input_roles":[{"role":"reference","max":4,"required":false}],"max_outputs":8,"aspect_ratios":null,"output_formats":[]},
                    "edit":{"input_roles":[{"role":"edit_source","max":1,"required":true}],"max_outputs":1,"aspect_ratios":null,"output_formats":[]}},
           "sizing":{"kind":"presets","presets":["1024x1024","1536x1024"],"default_size":"1024x1024"},
           "qualities":["low","medium","high"],"transparent_background":true,"seed":false,"credits_per_image":6,"deprecation_date":null},
          {"id":"old-image","display_name":"Old","modes":{"generate":{"input_roles":[],"max_outputs":1}},
           "sizing":{"kind":"fixed"},"qualities":[],"transparent_background":false,"seed":false,"credits_per_image":null,"deprecation_date":"2026-01-01"},
          {"id":"upscaler","display_name":"Upscaler","modes":{"generate":{"input_roles":[{"role":"edit_source","max":1,"required":true}],"max_outputs":1}},
           "sizing":{"kind":"input_image","aspect_ratio":false},"qualities":[],"transparent_background":false,"seed":false,"deprecation_date":null},
          {"id":"flux-3-image","display_name":"FLUX 3","modes":{"generate":{"input_roles":[],"max_outputs":1,"aspect_ratios":{"kind":"discrete","values":["1:1"]}}},
           "sizing":{"kind":"aspect_ratio"},"qualities":[],"transparent_background":false,"seed":true,"credits_per_image":4,"deprecation_date":null,
           "tier":"flagship","blurb":"Fast","released_at":"2026-05-01","preview":false}
        ]}"""

        const val VIDEO_MODELS = """{"models":[
          {"id":"veo-4","object":"video_model","display_name":"Veo 4","modes":["text_to_video","image_to_video"],
           "input_roles":[{"role":"first_frame","max":1}],"duration":{"kind":"discrete","values":[4,8]},
           "aspect_ratios":["16:9","9:16"],"resolutions":["720p","1080p"],
           "defaults":{"duration_seconds":8,"aspect_ratio":"16:9","resolution":"720p"},"audio":"optional",
           "credits_per_second":{"720p":10,"1080p":20},"keyframes":null,"deprecation_date":null},
          {"id":"kling-3","display_name":"Kling 3","duration":{"kind":"range","min":3,"max":10,"step":1},"audio":"sometimes"},
          {"id":"old-video","display_name":"Old","deprecation_date":"2026-01-01"}
        ]}"""

        const val MUSIC_MODELS = """{"models":[
          {"id":"song-1","display_name":"Song","vocals":"optional","lyrics":{"max_chars":3000},
           "duration":{"control":"exact","min":3,"max":300,"default":60},"pricing":{"unit":"per_second","credits":0.5}},
          {"id":"loop-1","display_name":"Loop","vocals":"never","duration":{"control":"fixed","seconds":30},
           "pricing":{"unit":"per_song","credits":40}}
        ]}"""
    }
}
