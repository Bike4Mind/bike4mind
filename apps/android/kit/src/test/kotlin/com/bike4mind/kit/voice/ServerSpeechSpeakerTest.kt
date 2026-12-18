package com.bike4mind.kit.voice

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest

@OptIn(ExperimentalCoroutinesApi::class)
class ServerSpeechSpeakerTest {
    private val wire = FakeSpeechWire()
    private val player = FakeClipPlayer()
    private val fallback = RecordingSpeaker()

    private fun TestScope.makeSpeaker(
        wire: VoiceApi = this@ServerSpeechSpeakerTest.wire,
        player: AudioClipPlaying = this@ServerSpeechSpeakerTest.player,
        fallback: SpeechSpeaking = this@ServerSpeechSpeakerTest.fallback,
    ) = ServerSpeechSpeaker(wire, "v1", fallback, player, backgroundScope)

    @Test
    fun aClipIsFetchedInThePickedVoiceAndPlayed() = runTest {
        val speaker = makeSpeaker()
        speaker.speak("Hello there.")
        assertEquals(listOf("clip:v1:Hello there."), player.played)
        assertEquals(emptyList(), fallback.spoken)
        assertFalse(speaker.isDegraded)
    }

    @Test
    fun everyFailureSpeaksOnDeviceAndStaysThere() = runTest {
        val failures = listOf(
            VoiceWireException.Pending(), VoiceWireException.InsufficientCredits(), VoiceWireException.Rejected(422),
            VoiceWireException.RateLimited(), VoiceWireException.Server(500), VoiceWireException.Offline(),
            VoiceWireException.SignedOut(), VoiceWireException.MalformedResponse(), VoiceWireException.Unavailable(),
        )
        for (failure in failures) {
            val wire = FakeSpeechWire()
            val player = FakeClipPlayer()
            val fallback = RecordingSpeaker()
            wire.fail("One.", failure)
            val speaker = makeSpeaker(wire, player, fallback)

            speaker.speak("One.")
            speaker.speak("Two.")

            val name = failure.shape()
            assertEquals(listOf("One.", "Two."), fallback.spoken, name)
            assertEquals(listOf("One."), wire.requested, "no further calls after $name")
            assertEquals(emptyList(), player.played, name)
            assertTrue(speaker.isDegraded, name)
        }
    }

    @Test
    fun anUndecodableClipFallsBackAndLatches() = runTest {
        player.rejectsClips = true
        val speaker = makeSpeaker()
        speaker.speak("One.")
        speaker.speak("Two.")
        assertEquals(listOf("One.", "Two."), fallback.spoken)
        assertEquals(listOf("One."), wire.requested)
    }

    @Test
    fun stopMidFetchNeverPlaysTheLateClip() = runTest {
        wire.setHolding(true)
        val speaker = makeSpeaker()
        val speaking = launch { speaker.speak("Late.") }
        runCurrent()
        assertEquals(listOf("Late."), wire.requested)

        speaker.stop()
        wire.release()
        speaking.join()

        assertEquals(emptyList(), player.played)
        assertEquals(emptyList(), fallback.spoken, "a stopped chunk is not spoken on-device either")
        assertEquals(1, player.stopCount)
        assertFalse(speaker.isDegraded, "stopping is not a failure")
    }

    @Test
    fun aPreparedClipIsReusedNotFetchedTwice() = runTest {
        val speaker = makeSpeaker()
        speaker.prepare("One.")
        speaker.prepare("Two.")
        runCurrent()
        assertEquals(2, wire.requested.size)
        speaker.speak("One.")
        speaker.speak("Two.")
        assertEquals(listOf("One.", "Two."), wire.requested)
        assertEquals(listOf("clip:v1:One.", "clip:v1:Two."), player.played)
    }

    @Test
    fun prefetchingStopsAtTheLimit() = runTest {
        val speaker = makeSpeaker()
        for (text in listOf("One.", "Two.", "Three.", "Four.")) speaker.prepare(text)
        advanceTimeBy(50)
        runCurrent()
        assertEquals(ServerSpeechSpeaker.PREFETCH_LIMIT, wire.requested.size)
        assertEquals(setOf("One.", "Two."), wire.requested.toSet())

        speaker.speak("One.")
        runCurrent()
        assertTrue(wire.requested.contains("Three."))
        assertEquals(3, wire.requested.size, "a queued chunk starts fetching once a slot frees, not when it is spoken")

        for (text in listOf("Two.", "Three.", "Four.")) speaker.speak(text)
        assertEquals(4, wire.requested.size, "no chunk is fetched twice")
        assertEquals(listOf("One.", "Two.", "Three.", "Four.").map { "clip:v1:$it" }, player.played)
    }

    @Test
    fun anUnpreparedChunkIsFetchedWhenSpoken() = runTest {
        val speaker = makeSpeaker()
        speaker.speak("Solo.")
        assertEquals(listOf("Solo."), wire.requested)
    }

    @Test
    fun nothingIsPreparedOnceDegraded() = runTest {
        wire.fail("One.", VoiceWireException.Offline())
        val speaker = makeSpeaker()
        speaker.speak("One.")
        speaker.prepare("Two.")
        advanceTimeBy(30)
        runCurrent()
        assertEquals(listOf("One."), wire.requested)
    }
}
