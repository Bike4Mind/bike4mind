package com.bike4mind.app.voice

import android.Manifest
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Bundle
import android.speech.RecognitionListener
import android.speech.RecognizerIntent
import android.speech.SpeechRecognizer
import androidx.core.content.ContextCompat
import com.bike4mind.kit.voice.SpeechListening
import com.bike4mind.kit.voice.SpeechRecognitionEvent
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.consumeAsFlow

/**
 * The platform recognizer with partial results. Android ends a recognition session after a few seconds of
 * silence, far sooner than iOS, and the conversation treats a run of endings that heard nothing as a broken
 * recognizer; so a quiet ending (no match, speech timeout) restarts inside the same flow and only a real error
 * ends it. Main thread only, as SpeechRecognizer requires.
 */
class AndroidSpeechListener(private val context: Context) : SpeechListening {
    private var recognizer: SpeechRecognizer? = null
    private var events: Channel<SpeechRecognitionEvent>? = null

    override fun hasPermission(): Boolean =
        ContextCompat.checkSelfPermission(context, Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED

    override suspend fun start(): Flow<SpeechRecognitionEvent> {
        stop()
        if (!SpeechRecognizer.isRecognitionAvailable(context)) throw IllegalStateException("No speech recognizer")
        val channel = Channel<SpeechRecognitionEvent>(Channel.UNLIMITED)
        val created = SpeechRecognizer.createSpeechRecognizer(context)
        created.setRecognitionListener(Listener(created, channel))
        recognizer = created
        events = channel
        created.startListening(intent())
        return channel.consumeAsFlow()
    }

    override suspend fun stop() {
        events?.close()
        events = null
        recognizer?.run {
            cancel()
            destroy()
        }
        recognizer = null
    }

    private fun intent() = Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH)
        .putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM)
        .putExtra(RecognizerIntent.EXTRA_PARTIAL_RESULTS, true)
        .putExtra(RecognizerIntent.EXTRA_CALLING_PACKAGE, context.packageName)

    private inner class Listener(
        private val owner: SpeechRecognizer,
        private val channel: Channel<SpeechRecognitionEvent>,
    ) : RecognitionListener {
        private val current get() = recognizer === owner

        override fun onPartialResults(partialResults: Bundle?) {
            text(partialResults)?.let { channel.trySend(SpeechRecognitionEvent(it, isFinal = false)) }
        }

        override fun onResults(results: Bundle?) {
            text(results)?.let { channel.trySend(SpeechRecognitionEvent(it, isFinal = true)) }
            // A finished utterance is followed by a fresh session on the same flow, as after a quiet stretch.
            if (current) owner.startListening(intent())
        }

        override fun onError(error: Int) {
            if (!current) return
            when (error) {
                SpeechRecognizer.ERROR_NO_MATCH, SpeechRecognizer.ERROR_SPEECH_TIMEOUT -> owner.startListening(intent())
                else -> channel.close()
            }
        }

        private fun text(bundle: Bundle?): String? =
            bundle?.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION)?.firstOrNull()?.takeIf { it.isNotBlank() }

        override fun onReadyForSpeech(params: Bundle?) = Unit
        override fun onBeginningOfSpeech() = Unit
        override fun onRmsChanged(rmsdB: Float) = Unit
        override fun onBufferReceived(buffer: ByteArray?) = Unit
        override fun onEndOfSpeech() = Unit
        override fun onEvent(eventType: Int, params: Bundle?) = Unit
    }
}
