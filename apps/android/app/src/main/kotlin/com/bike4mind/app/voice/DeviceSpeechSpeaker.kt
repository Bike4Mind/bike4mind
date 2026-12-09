package com.bike4mind.app.voice

import android.content.Context
import android.speech.tts.TextToSpeech
import android.speech.tts.UtteranceProgressListener
import com.bike4mind.kit.voice.SpeechSpeaking
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import kotlin.coroutines.resume
import kotlinx.coroutines.CancellableContinuation
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.suspendCancellableCoroutine

/**
 * On-device text-to-speech: the voice when no premium voice is picked, and the fallback when one fails. An engine
 * that never initializes makes [speak] return at once, so a turn still ends and listening resumes.
 */
class DeviceSpeechSpeaker(context: Context) : SpeechSpeaking {
    private val ready = CompletableDeferred<Boolean>()
    private val pending = ConcurrentHashMap<String, CancellableContinuation<Unit>>()
    private val engine = TextToSpeech(context.applicationContext) { status -> ready.complete(status == TextToSpeech.SUCCESS) }

    init {
        engine.setAudioAttributes(VoiceAudio.attributes)
        engine.setOnUtteranceProgressListener(
            object : UtteranceProgressListener() {
                override fun onStart(utteranceId: String) = Unit
                override fun onDone(utteranceId: String) = finish(utteranceId)

                @Deprecated("Deprecated in the platform")
                override fun onError(utteranceId: String) = finish(utteranceId)
                override fun onError(utteranceId: String, errorCode: Int) = finish(utteranceId)
                override fun onStop(utteranceId: String, interrupted: Boolean) = finish(utteranceId)
            },
        )
    }

    override suspend fun speak(text: String) {
        if (!ready.await()) return
        val id = UUID.randomUUID().toString()
        suspendCancellableCoroutine { continuation ->
            pending[id] = continuation
            continuation.invokeOnCancellation {
                pending.remove(id)
                engine.stop()
            }
            if (engine.speak(text, TextToSpeech.QUEUE_FLUSH, null, id) != TextToSpeech.SUCCESS) finish(id)
        }
    }

    override suspend fun stop() {
        engine.stop()
        pending.keys.toList().forEach(::finish)
    }

    /** Releases the engine; this speaker is not used again. */
    fun shutdown() {
        pending.keys.toList().forEach(::finish)
        engine.shutdown()
    }

    private fun finish(id: String) {
        pending.remove(id)?.let { if (it.isActive) it.resume(Unit) }
    }
}
