package com.bike4mind.kit.studio

import com.bike4mind.kit.media.MediaItem
import com.bike4mind.kit.media.MediaKind
import java.time.Instant
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest

class RegionGeometryTest {
    private fun assertBox(expected: Box, actual: Box?) {
        assertNotNull(actual)
        listOf(expected.left to actual.left, expected.top to actual.top, expected.right to actual.right, expected.bottom to actual.bottom)
            .forEach { (e, a) -> assertEquals(e, a, 0.0001f) }
    }

    @Test
    fun aWideImageIsFittedAndCentredVertically() {
        assertBox(Box(0f, 150f, 400f, 350f), RegionGeometry.fittedFrame(2000f, 1000f, 400f, 500f))
        assertNull(RegionGeometry.fittedFrame(0f, 1000f, 400f, 500f))
    }

    @Test
    fun aDrawnBoxIsClippedToTheImageAndNormalised() {
        val frame = Box(0f, 150f, 400f, 350f)
        // Starts above the image: the part outside is dropped.
        assertBox(Box(0.25f, 0f, 0.5f, 0.5f), RegionGeometry.normalized(Box(100f, 100f, 200f, 250f), frame))
        assertNull(RegionGeometry.normalized(Box(0f, 0f, 400f, 140f), frame), "entirely outside")
        assertNull(RegionGeometry.normalized(Box(100f, 200f, 104f, 300f), frame), "a stray touch is too thin")
    }

    @Test
    fun aStoredRegionIsDrawnWhereverTheImageNowSits() {
        val normalized = Box(0.25f, 0f, 0.5f, 0.5f)
        assertBox(Box(100f, 150f, 200f, 250f), RegionGeometry.viewRect(normalized, Box(0f, 150f, 400f, 350f)))
        assertBox(Box(250f, 0f, 500f, 300f), RegionGeometry.viewRect(normalized, Box(0f, 0f, 1000f, 600f)))
    }

    @Test
    fun aMovedRegionStaysWholeInsideTheImage() {
        val rect = Box(0.1f, 0.1f, 0.3f, 0.4f)
        assertBox(Box(0.2f, 0.2f, 0.4f, 0.5f), RegionGeometry.moved(rect, 0.1f, 0.1f))
        assertBox(Box(0.8f, 0f, 1f, 0.3f), RegionGeometry.moved(rect, 2f, -2f))
    }

    @Test
    fun theBboxIsVerticalAxisFirst() {
        assertEquals(listOf(0.5, 0.25, 0.75, 1.0), EditRegion("r", Box(0.25f, 0.5f, 1f, 0.75f)).bbox)
    }
}

@OptIn(ExperimentalCoroutinesApi::class)
class RegionEditControllerTest {
    private val api = FakeStudioApi()
    private val item = MediaItem("f1", MediaKind.IMAGE, "fox.png", "image/png", Instant.EPOCH)

    private class Setup(val controller: RegionEditController, val tracker: GenerationTracker)

    private fun TestScope.setup(): Setup {
        val tracker = GenerationTracker(api, MemoryGenerationStore(), backgroundScope, now = { testScheduler.currentTime })
        return Setup(RegionEditController(item, api, tracker, backgroundScope, now = { 42 }), tracker)
    }

    @Test
    fun everyRegionNeedsAnInstructionBeforeItCanBeSent() = runTest {
        val controller = setup().controller
        assertFalse(controller.state.value.canSubmit)
        val first = controller.addRegion(Box(0f, 0f, 0.5f, 0.5f))!!
        val second = controller.addRegion(Box(0.5f, 0.5f, 1f, 1f))!!
        assertEquals(second.id, controller.state.value.selectedId)

        controller.setPrompt(first.id, "a hat")
        controller.setPrompt(second.id, "   ")
        assertFalse(controller.state.value.canSubmit)
        controller.setPrompt(second.id, "a scarf")
        assertTrue(controller.state.value.canSubmit)
    }

    @Test
    fun removingTheSelectedRegionSelectsTheLastOne() = runTest {
        val controller = setup().controller
        val first = controller.addRegion(Box(0f, 0f, 0.5f, 0.5f))!!
        val second = controller.addRegion(Box(0.5f, 0.5f, 1f, 1f))!!
        controller.select(first.id)
        controller.removeRegion(first.id)
        assertEquals(listOf(second.id), controller.state.value.regions.map { it.id })
        assertEquals(second.id, controller.state.value.selectedId)
    }

    @Test
    fun aMoveIsMeasuredFromWhereTheDragBegan() = runTest {
        val controller = setup().controller
        val start = Box(0.1f, 0.1f, 0.3f, 0.3f)
        val region = controller.addRegion(start)!!
        controller.moveRegion(region.id, start, 5f, 0f)
        assertEquals(1f, controller.state.value.regions.single().rect.right, 0.0001f, "held at the edge")
        controller.moveRegion(region.id, start, 0.1f, 0f)
        assertEquals(0.2f, controller.state.value.regions.single().rect.left, 0.0001f, "follows again on the way back")
    }

    @Test
    fun regionsStopAtTheServerLimit() = runTest {
        val controller = setup().controller
        repeat(RegionGeometry.MAXIMUM_REGIONS) { assertNotNull(controller.addRegion(Box(0f, 0f, 0.5f, 0.5f))) }
        assertFalse(controller.state.value.canAddRegion)
        assertNull(controller.addRegion(Box(0f, 0f, 0.5f, 0.5f)))
    }

    @Test
    fun aSubmittedEditIsTrackedAsOneImageGeneration() = runTest {
        val (controller, tracker) = setup().let { it.controller to it.tracker }
        val region = controller.addRegion(Box(0f, 0f, 0.5f, 0.5f))!!
        controller.setPrompt(region.id, "a hat")
        controller.selectModel("flux-3-image-klein")
        controller.selectModel("not-an-edit-model")

        controller.submit()
        runCurrent()

        assertEquals(ImageEditRequest("f1", "flux-3-image-klein", controller.state.value.regions), api.edits.single())
        assertEquals(listOf("j1"), tracker.generations.value.map { it.id })
        assertTrue(controller.state.value.started)
        assertFalse(controller.state.value.canSubmit, "a started edit is not sent twice")
    }

    @Test
    fun aRefusedEditKeepsTheRegionsAndSaysWhy() = runTest {
        val controller = setup().controller
        val region = controller.addRegion(Box(0f, 0f, 0.5f, 0.5f))!!
        controller.setPrompt(region.id, "a hat")
        api.editFailure = StudioRequestException(402, "insufficient_credits", null)

        controller.submit()
        runCurrent()

        assertEquals(StudioSubmitError.Refused(GenerationFailure.InsufficientCredits), controller.state.value.error)
        assertEquals(1, controller.state.value.regions.size)
        assertFalse(controller.state.value.started)
        assertTrue(controller.state.value.canSubmit)
    }
}
