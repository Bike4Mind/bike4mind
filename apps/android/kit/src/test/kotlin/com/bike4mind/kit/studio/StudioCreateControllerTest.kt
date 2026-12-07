package com.bike4mind.kit.studio

import com.bike4mind.kit.media.MediaError
import java.io.IOException
import kotlin.test.Test
import kotlin.test.assertFailsWith
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest

@OptIn(ExperimentalCoroutinesApi::class)
class StudioCreateControllerTest {
    private val wide = GenerationModel(
        "veo-4",
        "Veo 4",
        ModelCapabilities.Video(aspectRatios = listOf("16:9", "9:16"), resolutions = listOf("720p", "1080p"), defaultAspectRatio = "16:9", defaultResolution = "720p"),
    )
    private val narrow = GenerationModel("kling-3", "Kling 3", ModelCapabilities.Video(aspectRatios = listOf("16:9", "9:16"), defaultAspectRatio = "16:9"))
    private val api = FakeStudioApi().apply {
        models[GenerationKind.IMAGE] = listOf(GenerationModel("flux-3-image", "FLUX 3", ModelCapabilities.Image()))
        models[GenerationKind.VIDEO] = listOf(wide, narrow)
    }

    private class Setup(val controller: StudioCreateController, val tracker: GenerationTracker)

    private fun TestScope.setup(): Setup {
        val tracker = GenerationTracker(api, MemoryGenerationStore(), backgroundScope, now = { testScheduler.currentTime })
        val catalog = StudioModelCatalog(api::models, { "u1" })
        val controller = StudioCreateController(api, catalog, tracker, backgroundScope, now = { 42 })
        controller.loadModels()
        runCurrent()
        return Setup(controller, tracker)
    }

    @Test
    fun aSubmitTracksEveryJobAndClearsThePrompt() = runTest {
        val (controller, tracker) = setup().let { it.controller to it.tracker }
        api.jobIds = listOf("j1", "j2")
        controller.setPrompt("  a fox  ")
        assertTrue(controller.state.value.canSubmit)

        controller.submit()
        runCurrent()

        assertEquals(GenerationRequest(GenerationKind.IMAGE, "a fox", "flux-3-image"), api.generated.single())
        assertEquals(setOf("j1", "j2"), tracker.generations.value.map { it.id }.toSet())
        assertEquals("", controller.state.value.prompt)
        assertFalse(controller.state.value.submitting)
    }

    @Test
    fun aBlankOrMissingModelCannotSubmit() = runTest {
        val controller = setup().controller
        controller.setPrompt("   ")
        assertFalse(controller.state.value.canSubmit)

        controller.setPrompt("x".repeat(StudioCreateState.MAXIMUM_PROMPT_LENGTH + 1))
        assertFalse(controller.state.value.canSubmit)

        controller.selectKind(GenerationKind.MUSIC)
        controller.setPrompt("a waltz")
        runCurrent()
        assertNull(controller.state.value.selectedModel, "music has no fallback model")
        assertFalse(controller.state.value.canSubmit)
    }

    @Test
    fun aRefusalKeepsThePromptAndSaysWhy() = runTest {
        val controller = setup().controller
        controller.setPrompt("a fox")

        api.generateFailure = StudioRequestException(402, "insufficient_credits", "Not enough credits")
        controller.submit()
        runCurrent()
        assertEquals(StudioSubmitError.Refused(GenerationFailure.InsufficientCredits), controller.state.value.error)
        assertEquals("a fox", controller.state.value.prompt)

        api.generateFailure = StudioRequestException(422, "unsupported_size", "This model does not take 4096x4096.")
        controller.submit()
        runCurrent()
        assertEquals(StudioSubmitError.Rejected("unsupported_size", "This model does not take 4096x4096."), controller.state.value.error)

        api.generateFailure = IOException("offline")
        controller.submit()
        runCurrent()
        assertEquals(StudioSubmitError.Load(MediaError.Offline), controller.state.value.error)
    }

    @Test
    fun aFailedImageListFallsBackToAKnownModel() = runTest {
        api.modelsFailure = IOException("offline")
        val controller = setup().controller

        assertEquals("gpt-image-2", controller.state.value.selectedModel?.id)
    }

    @Test
    fun aModelSwitchNamesTheSettingsItReset() = runTest {
        val controller = setup().controller
        controller.selectKind(GenerationKind.VIDEO)
        runCurrent()
        val controls = controller.state.value.controls
        controller.setParam(controls.first { it.key == ParamKey.RESOLUTION }, ParamValue.Text("1080p"))
        controller.setParam(controls.first { it.key == ParamKey.ASPECT_RATIO }, ParamValue.Text("9:16"))

        controller.selectModel(narrow)

        assertEquals(GenerationParams(mapOf(ParamKey.ASPECT_RATIO to ParamValue.Text("9:16"))), controller.state.value.params)
        assertEquals(ParamsNote.Reset("Kling 3", listOf(ParamKey.RESOLUTION)), controller.state.value.note)
    }

    @Test
    fun settingsAreKeptPerKind() = runTest {
        val controller = setup().controller
        controller.selectKind(GenerationKind.VIDEO)
        runCurrent()
        controller.setParam(controller.state.value.controls.first { it.key == ParamKey.ASPECT_RATIO }, ParamValue.Text("9:16"))

        controller.selectKind(GenerationKind.IMAGE)
        controller.selectKind(GenerationKind.VIDEO)

        assertEquals(ParamValue.Text("9:16"), controller.state.value.params[ParamKey.ASPECT_RATIO])
    }

    @Test
    fun useTheseSettingsRestoresKindModelValuesAndAnEmptyPrompt() = runTest {
        val controller = setup().controller
        val handle = GenerationHandle(
            GenerationKind.VIDEO,
            "j1",
            "waves",
            0,
            "kling-3",
            GenerationParams(mapOf(ParamKey.ASPECT_RATIO to ParamValue.Text("9:16"))),
        )

        controller.useSettings(handle)
        runCurrent()

        val state = controller.state.value
        assertEquals(GenerationKind.VIDEO, state.kind)
        assertEquals("kling-3", state.selectedModel?.id)
        assertEquals(handle.params, state.params)
        assertEquals("waves", state.prompt)
        assertNull(state.note)
    }

    @Test
    fun useTheseSettingsFromARemovedModelSaysSo() = runTest {
        val controller = setup().controller
        controller.setPrompt("my own words")
        val handle = GenerationHandle(
            GenerationKind.VIDEO,
            "j1",
            "waves",
            0,
            "gone-model",
            GenerationParams(mapOf(ParamKey.RESOLUTION to ParamValue.Text("4k"))),
        )

        controller.useSettings(handle)
        runCurrent()

        val state = controller.state.value
        assertEquals("veo-4", state.selectedModel?.id)
        assertEquals(ParamsNote.Restored("Veo 4", originalMissing = true, someDropped = true), state.note)
        assertEquals("my own words", state.prompt, "a typed prompt is kept")
    }
    @Test
    fun aHeldRestoreDoesNotOverwriteALaterKindSelection() = runTest {
        val controller = setup().controller
        val gate = CompletableDeferred<Unit>()
        api.modelGate = gate
        val params = GenerationParams(mapOf(ParamKey.ASPECT_RATIO to ParamValue.Text("9:16")))
        controller.useSettings(GenerationHandle(GenerationKind.VIDEO, "old", "waves", 0, "veo-4", params))
        runCurrent()
        controller.selectKind(GenerationKind.IMAGE)
        controller.setPrompt("my later prompt")
        gate.complete(Unit)
        runCurrent()
        assertEquals(GenerationKind.IMAGE, controller.state.value.kind)
        assertEquals("my later prompt", controller.state.value.prompt)
        assertNull(controller.state.value.note)
        assertNull(controller.state.value.paramsByKind[GenerationKind.VIDEO], "obsolete restore must not write using another kind's models")
    }

    @Test
    fun aFailedAccountClearStopsGenerateBeforeAnyPaidRequest() = runTest {
        val graphScope = CoroutineScope(backgroundScope.coroutineContext + SupervisorJob())
        val store = object : GenerationStore {
            override suspend fun load(): List<GenerationHandle> = emptyList()
            override suspend fun save(handles: List<GenerationHandle>) { throw IOException("clear failed") }
        }
        val tracker = GenerationTracker(api, store, graphScope)
        assertFailsWith<IOException> { tracker.beginReset().await() }
        val controller = StudioCreateController(api, StudioModelCatalog(api::models, { "u2" }), tracker, backgroundScope)
        controller.loadModels()
        runCurrent()
        controller.setPrompt("keep these words")
        controller.submit()
        runCurrent()
        assertTrue(api.generated.isEmpty())
        assertEquals("keep these words", controller.state.value.prompt)
        assertEquals(StudioSubmitError.Load(MediaError.Offline), controller.state.value.error)
        assertFalse(controller.state.value.submitting)
        graphScope.cancel()
    }


    private val photo = com.bike4mind.kit.media.MediaItem("p1", com.bike4mind.kit.media.MediaKind.IMAGE, "Photo.jpg", "image/jpeg", java.time.Instant.EPOCH)
    private val animator = GenerationModel(
        "veo-4-i2v",
        "Veo 4 from an image",
        ModelCapabilities.Video(modes = listOf("image_to_video"), inputRoles = mapOf("first_frame" to 1)),
    )

    @Test
    fun aSeedBringsItsKindAndImagesAndNarrowsTheModels() = runTest {
        api.models[GenerationKind.VIDEO] = listOf(wide, animator)
        val controller = setup().controller
        controller.setPrompt("typed")

        controller.apply(StudioSeed(GenerationKind.VIDEO, "", listOf(StudioInput(VideoInputRole.FIRST_FRAME, photo))))
        runCurrent()

        val state = controller.state.value
        assertEquals(GenerationKind.VIDEO, state.kind)
        assertEquals("typed", state.prompt, "an empty seed prompt keeps what was typed")
        assertEquals(listOf(animator), state.availableModels)
        assertEquals(animator, state.selectedModel)
        assertEquals(null, state.inputIssue)
        assertTrue(state.canSubmit)

        controller.submit()
        runCurrent()
        assertEquals(listOf(GenerationInput(VideoInputRole.FIRST_FRAME, "p1")), api.generated.single().inputs)
        assertEquals(emptyList(), controller.state.value.inputs, "a sent request clears its images")
    }

    @Test
    fun imagesNoModelTakesOrWithoutAStartFrameBlockGenerate() = runTest {
        val controller = setup().controller
        controller.setPrompt("waves")

        controller.apply(StudioSeed(GenerationKind.VIDEO, "", listOf(StudioInput(VideoInputRole.FIRST_FRAME, photo))))
        runCurrent()
        assertEquals(InputIssue.NO_MODEL, controller.state.value.inputIssue)
        assertFalse(controller.state.value.canSubmit)

        controller.apply(StudioSeed(GenerationKind.VIDEO, "", listOf(StudioInput(VideoInputRole.LAST_FRAME, photo))))
        runCurrent()
        assertEquals(InputIssue.NEEDS_START_FRAME, controller.state.value.inputIssue)

        controller.removeInput(controller.state.value.inputs.single())
        assertEquals(null, controller.state.value.inputIssue)
        assertTrue(controller.state.value.canSubmit, "with nothing attached the text-to-video models are back")
    }

    @Test
    fun imagesAreSentOnlyForVideo() = runTest {
        api.models[GenerationKind.VIDEO] = listOf(wide, animator)
        val controller = setup().controller
        controller.apply(StudioSeed(GenerationKind.VIDEO, "waves", listOf(StudioInput(VideoInputRole.FIRST_FRAME, photo))))
        runCurrent()

        controller.selectKind(GenerationKind.IMAGE)
        runCurrent()
        controller.submit()
        runCurrent()

        assertEquals(emptyList(), api.generated.single().inputs)
        assertEquals(1, controller.state.value.inputs.size, "kept for when the person goes back to video")
    }

    @Test
    fun attachingImagesCarriesTheSettingsToTheModelThatTakesThem() = runTest {
        api.models[GenerationKind.VIDEO] = listOf(
            wide,
            GenerationModel(
                "veo-4-i2v",
                "Veo 4 from an image",
                ModelCapabilities.Video(modes = listOf("image_to_video"), inputRoles = mapOf("first_frame" to 1), resolutions = listOf("720p"), defaultResolution = "720p"),
            ),
        )
        val controller = setup().controller
        controller.selectKind(GenerationKind.VIDEO)
        runCurrent()
        controller.setParam(controller.state.value.controls.first { it.key == ParamKey.RESOLUTION }, ParamValue.Text("1080p"))
        controller.setPrompt("waves")

        controller.apply(StudioSeed(GenerationKind.VIDEO, "", listOf(StudioInput(VideoInputRole.FIRST_FRAME, photo))))
        runCurrent()
        assertEquals(ParamsNote.Reset("Veo 4 from an image", listOf(ParamKey.RESOLUTION)), controller.state.value.note)

        controller.submit()
        runCurrent()
        assertEquals("veo-4-i2v", api.generated.single().modelId)
        assertNull(api.generated.single().params.values[ParamKey.RESOLUTION])
    }

    @Test
    fun aFailedSendKeepsTheAttachedImages() = runTest {
        api.models[GenerationKind.VIDEO] = listOf(wide, animator)
        val controller = setup().controller
        controller.apply(StudioSeed(GenerationKind.VIDEO, "waves", listOf(StudioInput(VideoInputRole.FIRST_FRAME, photo))))
        runCurrent()

        api.generateFailure = IOException("offline")
        controller.submit()
        runCurrent()

        assertEquals(1, controller.state.value.inputs.size)
        assertTrue(controller.state.value.error != null)
    }

    @Test
    fun removingTheImagesBringsBackTheModelThePersonPicked() = runTest {
        val picked = GenerationModel("kling-3", "Kling 3", ModelCapabilities.Video(modes = listOf("text_to_video")))
        api.models[GenerationKind.VIDEO] = listOf(wide, picked, animator)
        val controller = setup().controller
        controller.selectKind(GenerationKind.VIDEO)
        runCurrent()
        controller.selectModel(picked)
        controller.apply(StudioSeed(GenerationKind.VIDEO, "waves", listOf(StudioInput(VideoInputRole.FIRST_FRAME, photo))))
        runCurrent()
        assertEquals(animator.id, controller.state.value.selectedModel?.id)

        controller.removeInput(controller.state.value.inputs.single())
        runCurrent()
        assertEquals("kling-3", controller.state.value.selectedModel?.id)
    }
}
