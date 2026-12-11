package com.bike4mind.app.voice

import android.content.Intent
import android.media.AudioManager
import android.os.Looper
import com.bike4mind.kit.voice.VoiceAudioEvent
import java.time.Duration
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.UnconfinedTestDispatcher
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config

@OptIn(ExperimentalCoroutinesApi::class)
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [36])
class AudioFocusSessionTest {
    private val app = RuntimeEnvironment.getApplication()
    private val audio = shadowOf(app.getSystemService(AudioManager::class.java))
    private val session = AudioFocusSession(app)

    private fun TestScope.received(): List<VoiceAudioEvent> {
        val events = mutableListOf<VoiceAudioEvent>()
        backgroundScope.launch(UnconfinedTestDispatcher(testScheduler)) { session.events().collect { events += it } }
        return events
    }

    private fun focusChange(change: Int) = audio.lastAudioFocusRequest.listener.onAudioFocusChange(change)

    private fun waitOnMain(millis: Long) = shadowOf(Looper.getMainLooper()).idleFor(Duration.ofMillis(millis))

    @Test
    fun activatingTakesTransientFocusAndDeactivatingGivesItBack() = runTest {
        session.activate()
        val request = audio.lastAudioFocusRequest.audioFocusRequest
        assertEquals(AudioManager.AUDIOFOCUS_GAIN_TRANSIENT, request.focusGain)

        session.deactivate()
        assertEquals(request, audio.lastAbandonedAudioFocusRequest)
    }

    @Test
    fun refusedFocusFailsActivation() = runTest {
        audio.setNextFocusRequestResponse(AudioManager.AUDIOFOCUS_REQUEST_FAILED)
        val failure = runCatching { session.activate() }.exceptionOrNull()
        assertTrue(failure is IllegalStateException)
    }

    @Test
    fun aBriefTransientLossIsNotAnInterruption() = runTest {
        val events = received()
        session.activate()

        focusChange(AudioManager.AUDIOFOCUS_LOSS_TRANSIENT)
        waitOnMain(500)
        focusChange(AudioManager.AUDIOFOCUS_GAIN)
        waitOnMain(2_000)

        assertEquals(emptyList<VoiceAudioEvent>(), events)
    }

    @Test
    fun aLastingTransientLossPausesAndItsReturnResumes() = runTest {
        val events = received()
        session.activate()

        focusChange(AudioManager.AUDIOFOCUS_LOSS_TRANSIENT)
        waitOnMain(1_100)
        focusChange(AudioManager.AUDIOFOCUS_GAIN)

        assertEquals(listOf(VoiceAudioEvent.InterruptionBegan, VoiceAudioEvent.InterruptionEnded(shouldResume = true)), events)
    }

    @Test
    fun aPermanentLossGivesFocusUpSoResumingAsksAgain() = runTest {
        val events = received()
        session.activate()
        val first = audio.lastAudioFocusRequest.audioFocusRequest

        focusChange(AudioManager.AUDIOFOCUS_LOSS)
        assertEquals(listOf<VoiceAudioEvent>(VoiceAudioEvent.InterruptionBegan), events)
        assertEquals(first, audio.lastAbandonedAudioFocusRequest)

        session.activate()
        assertNotNull(audio.lastAudioFocusRequest)
        assertTrue(audio.lastAudioFocusRequest.audioFocusRequest !== first)
    }

    @Test
    fun headphonesUnpluggingIsReportedUntilDeactivated() = runTest {
        val events = received()
        session.activate()

        app.sendBroadcast(Intent(AudioManager.ACTION_AUDIO_BECOMING_NOISY))
        waitOnMain(0)
        assertEquals(listOf<VoiceAudioEvent>(VoiceAudioEvent.OutputRouteLost), events)

        session.deactivate()
        app.sendBroadcast(Intent(AudioManager.ACTION_AUDIO_BECOMING_NOISY))
        waitOnMain(0)
        assertEquals(1, events.size)
    }
}
