package com.bike4mind.app.voice

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.media.AudioAttributes
import android.media.AudioFocusRequest
import android.media.AudioManager
import android.os.Handler
import android.os.Looper
import androidx.core.content.ContextCompat
import com.bike4mind.kit.voice.VoiceAudioEvent
import com.bike4mind.kit.voice.VoiceAudioSessionControlling
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableSharedFlow

/** What every voice sound plays as, so the system routes and ducks it like an assistant. */
internal object VoiceAudio {
    val attributes: AudioAttributes = AudioAttributes.Builder()
        .setUsage(AudioAttributes.USAGE_ASSISTANT)
        .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
        .build()
}

/**
 * Audio focus for a conversation, reported as [VoiceAudioEvent]s: a call or another app taking focus pauses it,
 * focus coming back resumes it, and headphones unplugging (ACTION_AUDIO_BECOMING_NOISY) pauses it until the user
 * resumes, so the reply never jumps to the loudspeaker. Main thread only.
 */
class AudioFocusSession(context: Context) : VoiceAudioSessionControlling {
    private val appContext = context.applicationContext
    private val audio = appContext.getSystemService(AudioManager::class.java)
    private val events = MutableSharedFlow<VoiceAudioEvent>(extraBufferCapacity = EVENT_BUFFER)
    private var request: AudioFocusRequest? = null
    private val main = Handler(Looper.getMainLooper())
    private var interrupted = false
    private val transientLoss = Runnable { reportInterruption() }
    private var listeningForNoise = false

    private val noisy = object : BroadcastReceiver() {
        override fun onReceive(context: Context, intent: Intent) {
            events.tryEmit(VoiceAudioEvent.OutputRouteLost)
        }
    }

    override fun events(): Flow<VoiceAudioEvent> = events

    override suspend fun activate() {
        if (request != null) return
        val focus = AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN_TRANSIENT)
            .setAudioAttributes(VoiceAudio.attributes)
            .setOnAudioFocusChangeListener(::focusChanged, main)
            .build()
        if (audio.requestAudioFocus(focus) != AudioManager.AUDIOFOCUS_REQUEST_GRANTED) {
            throw IllegalStateException("Audio focus refused")
        }
        request = focus
        interrupted = false
        if (!listeningForNoise) {
            ContextCompat.registerReceiver(
                appContext,
                noisy,
                IntentFilter(AudioManager.ACTION_AUDIO_BECOMING_NOISY),
                ContextCompat.RECEIVER_NOT_EXPORTED,
            )
            listeningForNoise = true
        }
    }

    /**
     * The platform recognizer takes exclusive transient focus for a few milliseconds each time it starts, so a
     * transient loss counts only once it outlasts [TRANSIENT_LOSS_GRACE_MS]; a call or another app's playback does.
     */
    private fun focusChanged(change: Int) {
        when (change) {
            AudioManager.AUDIOFOCUS_LOSS -> {
                main.removeCallbacks(transientLoss)
                // No focus comes back after a permanent loss, so resuming must ask again.
                request?.let(audio::abandonAudioFocusRequest)
                request = null
                reportInterruption()
            }
            AudioManager.AUDIOFOCUS_LOSS_TRANSIENT -> main.postDelayed(transientLoss, TRANSIENT_LOSS_GRACE_MS)
            AudioManager.AUDIOFOCUS_GAIN -> {
                main.removeCallbacks(transientLoss)
                if (interrupted) {
                    interrupted = false
                    events.tryEmit(VoiceAudioEvent.InterruptionEnded(shouldResume = true))
                }
            }
        }
    }

    private fun reportInterruption() {
        if (interrupted) return
        interrupted = true
        events.tryEmit(VoiceAudioEvent.InterruptionBegan)
    }

    override suspend fun deactivate() {
        main.removeCallbacks(transientLoss)
        interrupted = false
        request?.let(audio::abandonAudioFocusRequest)
        request = null
        if (listeningForNoise) {
            appContext.unregisterReceiver(noisy)
            listeningForNoise = false
        }
    }

    private companion object {
        const val EVENT_BUFFER = 8
        const val TRANSIENT_LOSS_GRACE_MS = 1_000L
    }
}
