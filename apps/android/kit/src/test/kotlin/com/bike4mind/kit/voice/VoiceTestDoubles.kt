package com.bike4mind.kit.voice

import kotlinx.coroutines.CompletableDeferred

/** Compares errors by case and status, since the exception classes have no equality. */
fun VoiceWireException.shape(): String = when (this) {
    is VoiceWireException.Unavailable -> "unavailable"
    is VoiceWireException.Pending -> "pending"
    is VoiceWireException.InsufficientCredits -> "insufficientCredits"
    is VoiceWireException.Rejected -> "rejected($status)"
    is VoiceWireException.RateLimited -> "rateLimited"
    is VoiceWireException.Server -> "server($status)"
    is VoiceWireException.Offline -> "offline"
    is VoiceWireException.SignedOut -> "signedOut"
    is VoiceWireException.MalformedResponse -> "malformedResponse"
}

/** The typed error [body] throws, or null when it returns. */
suspend fun voiceError(body: suspend () -> Unit): VoiceWireException? =
    try {
        body()
        null
    } catch (e: VoiceWireException) {
        e
    }

/** Scripted voice routes: each call returns the configured result and is counted. */
class FakeVoiceApi : VoiceApi {
    var flag: Result<Boolean> = Result.success(true)
    var voices: Result<List<VoiceOption>> = Result.success(emptyList())

    /** When set, the flag read waits for it to complete. */
    var flagGate: CompletableDeferred<Unit>? = null
    var voiceListCalls = 0
        private set
    var flagCalls = 0
        private set

    override suspend fun voiceSessionsEnabled(): Boolean {
        flagCalls += 1
        flagGate?.await()
        return flag.getOrThrow()
    }

    override suspend fun listVoices(): List<VoiceOption> {
        voiceListCalls += 1
        return voices.getOrThrow()
    }

    override suspend fun synthesizeSpeech(text: String, voiceId: String): ByteArray = ByteArray(0)
}

/** Speech synthesis with a scripted outcome per text. With [setHolding], each call waits for [release]. */
class FakeSpeechWire : VoiceApi {
    val requested = mutableListOf<String>()
    private val failures = mutableMapOf<String, VoiceWireException>()
    private var gate: CompletableDeferred<Unit>? = null

    fun fail(text: String, error: VoiceWireException) {
        failures[text] = error
    }

    fun setHolding(holding: Boolean) {
        gate = if (holding) CompletableDeferred() else null
    }

    fun release() {
        gate?.complete(Unit)
        gate = null
    }

    override suspend fun voiceSessionsEnabled(): Boolean = true

    override suspend fun listVoices(): List<VoiceOption> = emptyList()

    override suspend fun synthesizeSpeech(text: String, voiceId: String): ByteArray {
        requested.add(text)
        gate?.await()
        failures[text]?.let { throw it }
        return "clip:$voiceId:$text".encodeToByteArray()
    }
}

class FakeClipPlayer : AudioClipPlaying {
    val played = mutableListOf<String>()
    var stopCount = 0
        private set
    var rejectsClips = false

    class UndecodableClip : Exception("undecodable")

    override suspend fun play(clip: ByteArray) {
        if (rejectsClips) throw UndecodableClip()
        played.add(clip.decodeToString())
    }

    override suspend fun stop() {
        stopCount += 1
    }
}

/** Records what is spoken. With [holding], each chunk "plays" until [finishCurrent] or [stop]. */
class RecordingSpeaker : SpeechSpeaking {
    val spoken = mutableListOf<String>()
    var stopCount = 0
        private set
    var holding = false
    private var playing: CompletableDeferred<Unit>? = null

    override suspend fun speak(text: String) {
        spoken.add(text)
        if (!holding) return
        val gate = CompletableDeferred<Unit>().also { playing = it }
        gate.await()
    }

    override suspend fun stop() {
        stopCount += 1
        finishCurrent()
    }

    fun finishCurrent() {
        playing?.complete(Unit)
        playing = null
    }
}

/** Each [play] runs until [finish] or [stop]; [failNext] makes the next one throw. */
class FakeSamplePlayer : VoiceSamplePlaying {
    val played = mutableListOf<String>()
    var stopCount = 0
        private set
    private var failNext = false
    private var playing: CompletableDeferred<Unit>? = null

    class LoadFailed : Exception("load failed")

    fun setFailNext() {
        failNext = true
    }

    override suspend fun play(url: String) {
        played.add(url)
        if (failNext) {
            failNext = false
            throw LoadFailed()
        }
        val gate = CompletableDeferred<Unit>().also { playing = it }
        gate.await()
    }

    override suspend fun stop() {
        stopCount += 1
        finish()
    }

    fun finish() {
        playing?.complete(Unit)
        playing = null
    }
}
