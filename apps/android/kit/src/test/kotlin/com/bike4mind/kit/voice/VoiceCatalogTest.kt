package com.bike4mind.kit.voice

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.launch
import kotlinx.coroutines.async
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.currentTime
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest

private const val BASE = "https://app.example.test"
private val alice = VoiceOption(id = "v1", name = "Alice")
private val bob = VoiceOption(id = "v2", name = "Bob")

@OptIn(ExperimentalCoroutinesApi::class)
class VoiceCatalogTest {
    private val store = MemoryVoiceSelectionStore()
    private val api = FakeVoiceApi()
    private var userId: String? = "user-1"
    private val user1 = VoiceAccount.of("user-1", BASE)

    private fun TestScope.makeModel(premiumVoiceWaitMs: Long = 3_000) = VoiceCatalog(
        wire = api,
        voiceSessionsEnabled = api::voiceSessionsEnabled,
        store = store,
        scope = backgroundScope,
        currentAccount = { userId?.let { VoiceAccount.of(it, BASE) } },
        premiumVoiceWaitMs = premiumVoiceWaitMs,
    )

    @Test
    fun flagOffIsUnavailableAndSkipsTheCatalog() = runTest {
        api.flag = Result.success(false)
        val model = makeModel()
        model.load()
        assertEquals(VoiceCatalog.State.Unavailable, model.state.value)
        assertEquals(0, api.voiceListCalls)
        assertNull(model.premiumVoice())
    }

    /** Flag on but the catalog refused (403 voiceV2Enabled off, 503 provider_not_configured; see VoiceWireTest). */
    @Test
    fun aCatalogRefusalIsUnavailableNotAnError() = runTest {
        api.voices = Result.failure(VoiceWireException.Unavailable())
        val model = makeModel()
        model.load()
        assertEquals(VoiceCatalog.State.Unavailable, model.state.value)
        assertNull(model.premiumVoice())
    }

    @Test
    fun offlineAndServerFailuresAreQuiet() = runTest {
        api.flag = Result.failure(VoiceWireException.Offline())
        var model = makeModel()
        model.load()
        assertEquals(VoiceCatalog.State.Failed(VoiceCatalog.Failure.OFFLINE), model.state.value)

        api.flag = Result.success(true)
        api.voices = Result.failure(VoiceWireException.Server(502))
        model = makeModel()
        model.load()
        assertEquals(VoiceCatalog.State.Failed(VoiceCatalog.Failure.SERVER), model.state.value)
    }

    @Test
    fun aClientConfigThatCannotBeReachedIsOffline() = runTest {
        api.flag = Result.failure(java.io.IOException("no network"))
        val model = makeModel()
        model.load()
        assertEquals(VoiceCatalog.State.Failed(VoiceCatalog.Failure.OFFLINE), model.state.value)
        assertEquals(0, api.voiceListCalls)
    }

    @Test
    fun signedOutLoadsNoSelectionAndSpeaksOnDevice() = runTest {
        userId = null
        api.voices = Result.success(listOf(VoiceOption("v1", "Rachel", emptyMap())))
        val model = makeModel()
        model.load()
        assertNull(model.selection.value)
        assertNull(model.premiumVoice())
    }

    @Test
    fun anEmptyCatalogLoads() = runTest {
        val model = makeModel()
        model.load()
        assertEquals(VoiceCatalog.State.Loaded(emptyList()), model.state.value)
    }

    @Test
    fun aSelectionIsUsedWhileItIsInTheCatalog() = runTest {
        api.voices = Result.success(listOf(alice, bob))
        val model = makeModel()
        model.load()
        model.select(bob)

        assertEquals("v2", model.premiumVoice())
        assertEquals(VoiceSelection("v2", "Bob"), store.selection(user1))
    }

    @Test
    fun noSelectionMeansOnDeviceSpeech() = runTest {
        api.voices = Result.success(listOf(alice))
        assertNull(makeModel().premiumVoice())
        assertEquals(0, api.flagCalls, "no stored pick answers without the network")
        assertEquals(0, api.voiceListCalls)
    }

    @Test
    fun noSelectionDoesNotWaitOnALoadSettingsStarted() = runTest {
        api.voices = Result.success(listOf(alice))
        val gate = CompletableDeferred<Unit>()
        api.flagGate = gate
        val model = makeModel(premiumVoiceWaitMs = 30_000)
        val settingsLoad = launch { model.load() }
        runCurrent()
        assertEquals(VoiceCatalog.State.Loading, model.state.value)

        val started = currentTime
        assertNull(model.premiumVoice())
        assertTrue(currentTime - started < 5_000, "no stored pick must not wait out the running load")

        gate.complete(Unit)
        settingsLoad.join()
    }

    @Test
    fun aSlowCatalogStartsTheConversationOnDevice() = runTest {
        api.voices = Result.success(listOf(alice))
        store.setSelection(VoiceSelection("v1", "Alice"), user1)
        val gate = CompletableDeferred<Unit>()
        api.flagGate = gate
        val model = makeModel(premiumVoiceWaitMs = 50)

        assertNull(model.premiumVoice())

        gate.complete(Unit)
        model.load()
        assertEquals("v1", model.premiumVoice(), "the load kept running and the next conversation uses the pick")
    }

    @Test
    fun aFirstLoadThatFailedBeforeTheFlagIsRetried() = runTest {
        api.flag = Result.failure(VoiceWireException.Offline())
        api.voices = Result.success(listOf(alice))
        store.setSelection(VoiceSelection("v1", "Alice"), user1)
        val model = makeModel()
        model.load()
        assertEquals(VoiceCatalog.State.Failed(VoiceCatalog.Failure.OFFLINE), model.state.value)

        api.flag = Result.success(true)
        assertEquals("v1", model.premiumVoice())
    }

    @Test
    fun aVoiceRemovedFromTheWorkspaceIsForgotten() = runTest {
        store.setSelection(VoiceSelection("gone", "Gone"), user1)
        api.voices = Result.success(listOf(alice))
        val model = makeModel()

        assertNull(model.premiumVoice())
        assertNull(model.selection.value)
        assertNull(store.selection(user1))
    }

    @Test
    fun aFailedRefreshKeepsAKnownSelection() = runTest {
        api.voices = Result.success(listOf(alice))
        val model = makeModel()
        model.load()
        model.select(alice)

        api.voices = Result.failure(VoiceWireException.Offline())
        model.load()
        assertEquals(VoiceCatalog.State.Failed(VoiceCatalog.Failure.OFFLINE), model.state.value)
        assertEquals("v1", model.premiumVoice())
    }

    @Test
    fun selectionsAreScopedToAccountAndServer() {
        val second = VoiceAccount.of("user-2", BASE)
        val otherServer = VoiceAccount.of("user-1", "https://staging.example.test")
        store.setSelection(VoiceSelection("v1", "Alice"), user1)

        assertNull(store.selection(second))
        assertNull(store.selection(otherServer))
        assertEquals("v1", store.selection(user1)?.id)
    }

    @Test
    fun theHostIsLowercasedAndAnUnparsableUrlKeepsItsText() {
        assertEquals("app.example.test", VoiceAccount.of("u", "https://APP.Example.test/path").host)
        assertEquals("not a url", VoiceAccount.of("u", "not a url").host)
    }

    @Test
    fun aSecondAccountDoesNotInheritTheFirstsSelection() = runTest {
        api.voices = Result.success(listOf(alice))
        val model = makeModel()
        model.load()
        model.select(alice)

        userId = "user-2"
        val other = makeModel()
        assertNull(other.premiumVoice())
        assertNull(other.selection.value)
    }

    @Test
    fun resetDropsTheCacheButKeepsEachAccountsPick() = runTest {
        api.voices = Result.success(listOf(alice))
        val model = makeModel()
        model.load()
        model.select(alice)

        model.reset()
        assertEquals(VoiceCatalog.State.Idle, model.state.value)
        assertNull(model.selection.value)

        userId = "user-2"
        assertNull(model.premiumVoice(), "another account never reads the first one's pick")

        model.reset()
        userId = "user-1"
        assertEquals("v1", model.premiumVoice(), "signing back in restores the pick")
    }

    @Test
    fun aLoadLandingAfterResetIsDropped() = runTest {
        api.voices = Result.success(listOf(alice))
        val gate = CompletableDeferred<Unit>()
        api.flagGate = gate
        val model = makeModel()
        val pending = launch { model.load() }
        runCurrent()

        model.reset()
        gate.complete(Unit)
        pending.join()
        runCurrent()

        assertEquals(VoiceCatalog.State.Idle, model.state.value)
        assertFalse(model.offersVoices)
    }

    @Test
    fun aConversationWaitsForALoadAlreadyRunning() = runTest {
        api.voices = Result.success(listOf(alice))
        store.setSelection(VoiceSelection("v1", "Alice"), user1)
        val gate = CompletableDeferred<Unit>()
        api.flagGate = gate
        val model = makeModel()
        val settingsLoad = launch { model.load() }
        runCurrent()
        assertEquals(VoiceCatalog.State.Loading, model.state.value)

        val conversation = async { model.premiumVoice() }
        runCurrent()
        gate.complete(Unit)
        assertEquals("v1", conversation.await())
        settingsLoad.join()
    }

    @Test
    fun selectionSurvivesANewModel() = runTest {
        api.voices = Result.success(listOf(alice))
        val model = makeModel()
        model.load()
        model.select(alice)

        val relaunched = makeModel()
        relaunched.load()
        assertEquals("v1", relaunched.selection.value?.id)
    }
}
