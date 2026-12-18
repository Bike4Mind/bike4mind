package com.bike4mind.kit.studio

import com.bike4mind.kit.environment.ServerEnvironment
import com.bike4mind.kit.media.FakeMediaApi
import com.bike4mind.kit.media.MediaItem
import com.bike4mind.kit.media.MediaKind
import com.bike4mind.kit.media.MediaPage
import com.bike4mind.kit.media.mediaItem
import io.ktor.client.HttpClient
import io.ktor.client.engine.mock.MockEngine
import io.ktor.client.engine.mock.respond
import io.ktor.http.HttpStatusCode
import io.ktor.http.content.TextContent
import java.io.IOException
import java.time.Instant
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonObject

private fun item(id: String, kind: MediaKind, name: String = "$id.bin") =
    MediaItem(id, kind, name, "${kind.wire}/x", Instant.EPOCH)

class SceneDraftTest {
    private val video = item("v1", MediaKind.VIDEO, "waves.mp4")
    private val audio = item("a1", MediaKind.AUDIO, "waltz.mp3")

    @Test
    fun aDraftStartsFromAVideoOrATrackButNotAnImage() {
        assertEquals(MediaKind.AUDIO, SceneDraft.startingFrom(video)?.partnerKind)
        assertEquals(MediaKind.VIDEO, SceneDraft.startingFrom(audio)?.partnerKind)
        assertNull(SceneDraft.startingFrom(item("i1", MediaKind.IMAGE)))
    }

    @Test
    fun anUntouchedDraftLeavesTheFadesToTheServer() {
        val request = SceneDraft(video = video, audio = audio).request
        assertEquals(SceneRequest("v1", "a1", SceneAudioFit.TRIM, label = "waves + waltz"), request)
    }

    @Test
    fun turningFadesOffSendsZeroAndATitleNamesTheTile() {
        val cover = item("c1", MediaKind.IMAGE)
        val request = SceneDraft(video, audio, cover, SceneAudioFit.LOOP, fades = false, title = "  Beach day ").request
        assertEquals(SceneRequest("v1", "a1", SceneAudioFit.LOOP, 0.0, 0.0, "c1", "Beach day", "Beach day"), request)
    }

    @Test
    fun eachIssueBlocksTheRequest() {
        assertEquals(SceneIssue.NEEDS_VIDEO, SceneDraft(audio = audio).issue)
        assertEquals(SceneIssue.NEEDS_AUDIO, SceneDraft(video = video).issue)
        val long = SceneDraft(video, audio, title = "x".repeat(SceneDraft.MAXIMUM_TITLE_LENGTH + 1))
        assertEquals(SceneIssue.TITLE_TOO_LONG, long.issue)
        assertNull(long.request)
        assertNull(SceneDraft(video, audio, title = "x".repeat(SceneDraft.MAXIMUM_TITLE_LENGTH)).issue)
    }

    @Test
    fun aSlotHoldingTheWrongKindIsNotSent() {
        assertNull(SceneDraft(video = audio, audio = audio).request)
        assertNull(SceneDraft(video, audio, cover = video).request?.coverFileId)
    }
}

class SceneWireTest {
    private val environment = ServerEnvironment.Custom("https://staging.example.test")

    private fun body(request: SceneRequest): JsonObject = Json.parseToJsonElement(StudioWire.sceneBody(request).toString()).jsonObject

    @Test
    fun aDefaultSceneSendsOnlyTheFilesAndTheFit() {
        assertEquals(
            Json.parseToJsonElement("""{"video_file_id":"v1","audio_file_id":"a1","audio":{"fit":"trim"}}"""),
            body(SceneRequest("v1", "a1")),
        )
    }

    @Test
    fun everyChoiceHasItsOwnKey() {
        val request = SceneRequest("v1", "a1", SceneAudioFit.LOOP, 0.0, 0.0, "c1", "Beach day")
        assertEquals(
            Json.parseToJsonElement(
                """{"video_file_id":"v1","audio_file_id":"a1","audio":{"fit":"loop","fade_in_seconds":0.0,""" +
                    """"fade_out_seconds":0.0},"cover_file_id":"c1","title":"Beach day"}""",
            ),
            body(request),
        )
    }

    @Test
    fun aSceneIsPostedAndTrackedUnderItsLabel() = runTest {
        var path: String? = null
        var sent: String? = null
        val wire = StudioWire(
            environment,
            HttpClient(
                MockEngine { request ->
                    path = request.url.encodedPath
                    sent = (request.body as TextContent).text
                    respond("""{"id":"s1","state":"pending"}""", HttpStatusCode.Accepted)
                },
            ),
        )
        val handle = wire.composeScene(SceneRequest("v1", "a1", label = "waves + waltz"), startedAt = 9)

        assertEquals("/api/v1/scene-compositions", path)
        assertEquals(body(SceneRequest("v1", "a1")), Json.parseToJsonElement(sent!!))
        assertEquals(GenerationHandle(GenerationKind.SCENE, "s1", "waves + waltz", 9), handle)
        assertEquals("/api/v1/scene-compositions", StudioWire.jobsPath(handle.kind))
    }

    @Test
    fun aMissingInputSaysWhy() = runTest {
        val wire = StudioWire(
            environment,
            HttpClient(
                MockEngine {
                    respond("""{"error":"That file is still being scanned","errorCode":"input_file_not_found"}""", HttpStatusCode.NotFound)
                },
            ),
        )
        val refusal = assertFailsWith<StudioRequestException> { wire.composeScene(SceneRequest("v1", "a1"), startedAt = 0) }
        assertEquals(StudioSubmitError.Rejected("input_file_not_found", "That file is still being scanned"), StudioSubmitError.from(refusal))
    }

    @Test
    fun aSceneHasNoModelsAndNoPromptBody() = runTest {
        val wire = StudioWire(environment, HttpClient(MockEngine { error("no request expected") }))
        assertEquals(emptyList(), wire.models(GenerationKind.SCENE))
        assertFailsWith<IllegalArgumentException> { StudioWire.body(GenerationRequest(GenerationKind.SCENE, "x", "m")) }
        assertFalse(GenerationKind.SCENE in GenerationKind.promptable)
    }
}

@OptIn(ExperimentalCoroutinesApi::class)
class SceneComposerControllerTest {
    private val api = FakeStudioApi()
    private val media = FakeMediaApi()
    private val video = mediaItem("v1", MediaKind.VIDEO)

    private class Setup(val controller: SceneComposerController, val tracker: GenerationTracker)

    private fun TestScope.setup(draft: SceneDraft = SceneDraft(video = video)): Setup {
        val tracker = GenerationTracker(api, MemoryGenerationStore(), backgroundScope, now = { testScheduler.currentTime })
        return Setup(SceneComposerController(draft, api, media, tracker, backgroundScope, now = { 42 }), tracker)
    }

    @Test
    fun theOpenSlotListsItsKindAndTheCoversListImages() = runTest {
        val track = mediaItem("a1", MediaKind.AUDIO)
        val image = mediaItem("i1", MediaKind.IMAGE)
        media.pages[MediaKind.AUDIO] = listOf(MediaPage(listOf(track), hasMore = false))
        media.pages[MediaKind.IMAGE] = listOf(MediaPage(listOf(image), hasMore = false))
        val controller = setup().controller

        controller.load()
        runCurrent()

        val state = controller.state.value
        assertEquals(MediaKind.AUDIO, state.openSlot)
        assertEquals(SceneChoices.Loaded(listOf(track)), state.partners)
        assertEquals(SceneChoices.Loaded(listOf(image)), state.covers)
        assertEquals(setOf(MediaKind.AUDIO, MediaKind.IMAGE), media.listCalls.map { it.first }.toSet())
    }

    @Test
    fun aFailedListIsShownAsFailed() = runTest {
        media.failure = IOException("offline")
        val controller = setup().controller
        controller.load()
        runCurrent()
        assertEquals(SceneChoices.Failed, controller.state.value.partners)
        assertEquals(SceneChoices.Failed, controller.state.value.covers)
    }

    @Test
    fun aPickFillsItsOwnSlotAndTheOpenSlotStays() = runTest {
        val controller = setup().controller
        assertFalse(controller.state.value.canSubmit)
        controller.pick(mediaItem("a1", MediaKind.AUDIO))
        controller.pick(mediaItem("i1", MediaKind.IMAGE))
        assertTrue(controller.state.value.canSubmit)
        assertEquals("a1", controller.state.value.draft.audio?.id)
        assertEquals("i1", controller.state.value.draft.cover?.id)
        assertEquals(MediaKind.AUDIO, controller.state.value.openSlot, "the list stays up so the pick can change")
        controller.clearCover()
        assertNull(controller.state.value.draft.cover)
    }

    @Test
    fun aComposedSceneIsTrackedAndNotSentTwice() = runTest {
        val (controller, tracker) = setup().let { it.controller to it.tracker }
        controller.pick(mediaItem("a1", MediaKind.AUDIO))
        controller.setFit(SceneAudioFit.LOOP)
        controller.setFades(false)
        controller.setTitle("Beach day")

        controller.submit()
        runCurrent()

        assertEquals(SceneRequest("v1", "a1", SceneAudioFit.LOOP, 0.0, 0.0, null, "Beach day", "Beach day"), api.scenes.single())
        assertEquals(listOf(GenerationKind.SCENE), tracker.generations.value.map { it.handle.kind })
        assertTrue(controller.state.value.started)
        controller.submit()
        runCurrent()
        assertEquals(1, api.scenes.size)
    }

    @Test
    fun aRefusedSceneKeepsTheDraftAndSaysWhy() = runTest {
        val controller = setup().controller
        controller.pick(mediaItem("a1", MediaKind.AUDIO))
        api.sceneFailure = StudioRequestException(422, "unsupported_input", "That file has no video stream")

        controller.submit()
        runCurrent()

        assertEquals(StudioSubmitError.Rejected("unsupported_input", "That file has no video stream"), controller.state.value.error)
        assertFalse(controller.state.value.started)
        assertTrue(controller.state.value.canSubmit)
    }
}
