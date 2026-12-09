package com.bike4mind.kit.voice

import kotlinx.coroutines.flow.Flow

/** One recognizer result. [text] is the whole utterance so far, not a delta. */
data class SpeechRecognitionEvent(val text: String, val isFinal: Boolean)

/** Streaming speech recognition, behind a seam so the conversation loop runs without a microphone. */
interface SpeechListening {
    /** Whether the microphone permission is granted; the screen asks for it before starting a conversation. */
    fun hasPermission(): Boolean

    /**
     * Starts a fresh recognition task. The flow is hot and completes when the task does (final result, error, a
     * quiet stretch). Throws when no recognizer is available.
     */
    suspend fun start(): Flow<SpeechRecognitionEvent>

    suspend fun stop()
}

/** Spoken output. [speak] returns when the text has finished or [stop] cut it off. */
interface SpeechSpeaking {
    suspend fun speak(text: String)

    suspend fun stop()
}

/**
 * A speaker that can start fetching a chunk before it is spoken, so a network voice has no gap between chunks.
 * The conversation calls [prepare] as each chunk is queued, in order, then [SpeechSpeaking.speak] with the same text.
 */
interface SpeechPrefetching {
    fun prepare(text: String)
}

/** Plays one encoded audio clip. [play] returns when the clip ends or [stop] cuts it off, and throws when it can't be decoded. */
interface AudioClipPlaying {
    suspend fun play(clip: ByteArray)

    suspend fun stop()
}

sealed interface VoiceAudioEvent {
    /** A call or another app took audio focus. */
    data object InterruptionBegan : VoiceAudioEvent

    data class InterruptionEnded(val shouldResume: Boolean) : VoiceAudioEvent

    /** Headphones went away. Playback must not jump to the speaker. */
    data object OutputRouteLost : VoiceAudioEvent
}

/** Audio focus for a conversation. The reply's echo in the mic is kept out of the transcript by [SpeechEchoFilter]. */
interface VoiceAudioSessionControlling {
    /** Throws when focus is refused. */
    suspend fun activate()

    suspend fun deactivate()

    /** Focus changes and route loss. Collected before [activate] so none is missed. */
    fun events(): Flow<VoiceAudioEvent>
}

/** Plays a voice's static sample from an https URL. [play] returns when it ends or [stop] cuts it off, and throws when it can't load. */
interface VoiceSamplePlaying {
    suspend fun play(url: String)

    suspend fun stop()
}

/** One premium voice from the deployment's ElevenLabs workspace. */
data class VoiceOption(
    val id: String,
    val name: String,
    /** Provider labels such as `accent` and `gender`. Often empty. */
    val labels: Map<String, String> = emptyMap(),
    /** A short static sample (https only); playing it costs no credits. */
    val previewUrl: String? = null,
)

/** Why a voice call did not produce a usable result. Every case is a reason to fall back to on-device speech. */
sealed class VoiceWireException(message: String) : Exception(message) {
    /** Premium voices are off or unconfigured (403/503 on the catalog, or a `provider_not_configured` 401 on speech). */
    class Unavailable : VoiceWireException("Premium voices are unavailable")

    /** The clip outlasted the server's synchronous wait and became a background job (202). */
    class Pending : VoiceWireException("The clip is still being made")
    class InsufficientCredits : VoiceWireException("Not enough credits")

    /** The server or provider rejected the request (bad voice, oversized text, validation). */
    class Rejected(val status: Int) : VoiceWireException("Rejected with HTTP $status")
    class RateLimited : VoiceWireException("Rate limited")
    class Server(val status: Int) : VoiceWireException("The server answered HTTP $status")
    class Offline : VoiceWireException("Offline")
    class SignedOut : VoiceWireException("Signed out")
    class MalformedResponse : VoiceWireException("Malformed response")
}

/** The voice routes. Every method throws [VoiceWireException], or CancellationException when cancelled. */
interface VoiceApi {
    /** `features.voice_sessions` from `GET /api/v1/client-config`; a missing key reads as off. */
    suspend fun voiceSessionsEnabled(): Boolean

    suspend fun listVoices(): List<VoiceOption>

    /** One mp3 clip of [text] spoken in [voiceId]. */
    suspend fun synthesizeSpeech(text: String, voiceId: String): ByteArray
}
