package com.bike4mind.kit.voice

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest

private const val BASE = "https://app.example.test"
private val alice = VoiceOption(id = "v1", name = "Alice", previewUrl = "https://cdn.example.test/v1.mp3")
private val bob = VoiceOption(id = "v2", name = "Bob", previewUrl = "https://cdn.example.test/v2.mp3")
private val quiet = VoiceOption(id = "v3", name = "Quiet")

@OptIn(ExperimentalCoroutinesApi::class)
class VoicePickerTest {
    private val store = MemoryVoiceSelectionStore()
    private val api = FakeVoiceApi().apply { voices = Result.success(listOf(alice, bob, quiet)) }
    private val samples = FakeSamplePlayer()

    private suspend fun TestScope.makeModel(): Pair<VoicePicker, VoiceCatalog> {
        val catalog = VoiceCatalog(api, api::voiceSessionsEnabled, store, backgroundScope, { VoiceAccount.of("user-1", BASE) })
        val model = VoicePicker(catalog, samples)
        model.load()
        return model to catalog
    }

    @Test
    fun selectingAndClearingPersistsAcrossAReinit() = runTest {
        val (model, catalog) = makeModel()
        model.select(bob)
        assertEquals("v2", model.selectedId)
        assertEquals("v2", catalog.premiumVoice())

        val (relaunched, _) = makeModel()
        assertEquals("v2", relaunched.selectedId, "the pick survives a relaunch")

        relaunched.select(null)
        val (again, _) = makeModel()
        assertNull(again.selectedId)
    }

    @Test
    fun onlyOneSamplePlaysAtATime() = runTest {
        val (model, _) = makeModel()
        val first = launch { model.toggleSample(alice) }
        runCurrent()
        assertEquals("v1", model.playingSampleId.value)
        val second = launch { model.toggleSample(bob) }
        runCurrent()
        assertEquals("v2", model.playingSampleId.value)
        first.join()
        assertEquals("v2", model.playingSampleId.value, "the first sample ending does not clear the second")
        assertTrue(samples.stopCount >= 1)

        samples.finish()
        second.join()
        assertNull(model.playingSampleId.value)
    }

    @Test
    fun tappingThePlayingSampleStopsIt() = runTest {
        val (model, _) = makeModel()
        val playing = launch { model.toggleSample(alice) }
        runCurrent()
        assertEquals("v1", model.playingSampleId.value)
        model.toggleSample(alice)
        playing.join()
        assertNull(model.playingSampleId.value)
    }

    @Test
    fun aVoiceWithoutASampleHasNoPlayButton() = runTest {
        val (model, _) = makeModel()
        assertFalse(model.canPlaySample(quiet))
        assertTrue(model.canPlaySample(alice))
        model.toggleSample(quiet)
        assertEquals(emptyList(), samples.played)
    }

    @Test
    fun leavingTheScreenStopsTheSample() = runTest {
        val (model, _) = makeModel()
        val playing = launch { model.toggleSample(alice) }
        runCurrent()
        assertEquals("v1", model.playingSampleId.value)
        model.stopSample()
        playing.join()
        assertNull(model.playingSampleId.value)
    }

    @Test
    fun pickingAVoiceStopsTheSample() = runTest {
        val (model, _) = makeModel()
        val playing = launch { model.toggleSample(alice) }
        runCurrent()
        assertEquals("v1", model.playingSampleId.value)
        model.select(bob)
        playing.join()
        assertNull(model.playingSampleId.value)
    }

    @Test
    fun aSampleThatFailsToLoadResetsQuietly() = runTest {
        val (model, _) = makeModel()
        samples.setFailNext()
        model.toggleSample(alice)
        assertNull(model.playingSampleId.value)
    }

    @Test
    fun aFailedOrEmptyCatalogIsEmptyNotAnError() = runTest {
        api.voices = Result.failure(VoiceWireException.Offline())
        val (failed, _) = makeModel()
        assertTrue(failed.isEmpty)
        assertEquals(emptyList(), failed.voices)

        api.voices = Result.success(emptyList())
        val (empty, catalog) = makeModel()
        assertTrue(empty.isEmpty)
        assertTrue(catalog.offersVoices, "the row stays so the user can retry")
    }

    @Test
    fun theRowIsHiddenWhenVoicesAreOff() = runTest {
        api.flag = Result.success(false)
        val (_, off) = makeModel()
        assertFalse(off.offersVoices)

        api.flag = Result.success(true)
        api.voices = Result.failure(VoiceWireException.Unavailable())
        val (_, refused) = makeModel()
        assertFalse(refused.offersVoices)
    }
}
