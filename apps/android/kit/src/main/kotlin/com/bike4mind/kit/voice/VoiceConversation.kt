package com.bike4mind.kit.voice

import com.bike4mind.kit.chat.ChatBackend
import com.bike4mind.kit.chat.ChatReceipt
import com.bike4mind.kit.networking.ApiException
import com.bike4mind.kit.sessions.Quest
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock

enum class VoiceConversationError { PERMISSION_DENIED, RECOGNIZER_UNAVAILABLE, AUDIO_SESSION_UNAVAILABLE, SIGNED_OUT }

enum class VoicePauseReason {
    /** A call or another app took audio focus. */
    INTERRUPTED,

    /** Headphones went away; resuming is the user's call so audio never jumps to the speaker. */
    OUTPUT_LOST,
}

sealed interface VoicePhase {
    data object Idle : VoicePhase

    /** Stopped, waiting for a first send in flight so its new session is not lost. */
    data object Ending : VoicePhase
    data object Listening : VoicePhase
    data object Sending : VoicePhase
    data object Streaming : VoicePhase
    data object Speaking : VoicePhase
    data class Paused(val reason: VoicePauseReason) : VoicePhase
    data class Failed(val error: VoiceConversationError) : VoicePhase
}

/** One spoken exchange as the voice screen shows it. The real transcript is the session's normal turns. */
data class VoiceExchange(val id: Int, val userText: String, val replyText: String, val wasInterrupted: Boolean = false)

data class VoiceConversationState(
    val phase: VoicePhase = VoicePhase.Idle,
    /** What the user is saying right now. */
    val liveTranscript: String = "",
    val exchanges: List<VoiceExchange> = emptyList(),
    /** A short, spoken note about the last turn that did not go to plan (refused, needs approval). */
    val notice: String? = null,
    val isMuted: Boolean = false,
    /** The session the conversation is in; known after the first reply when started from a new chat. */
    val sessionId: String? = null,
)

/** The notices the conversation speaks, localized by the app. */
data class VoicePhrases(
    val sendFailed: String,
    val needsApproval: String,
    val tooSlow: String,
    val outOfCredits: String,
    val spendCapReached: String,
    val somethingWentWrong: String,
)

/**
 * The hands-free loop: listen -> send -> stream -> speak -> listen again, with barge-in.
 *
 * ```
 * idle -> listening -> sending -> streaming <-> speaking -> listening
 *            ^            |           |            |
 *            +---- barge-in (speech or tap) ------+
 * listening/... -> paused(reason) -> listening   (focus loss, route loss)
 * ```
 *
 * The recognizer keeps running while the reply is spoken, so talking over it interrupts it. Each turn is a plain
 * chat send; nothing about the session is voice-specific server-side. Twin of apps/ios B4MKit/Voice/
 * VoiceConversationModel.swift, without its brief-only opening and utterance handler. Every call must come from
 * [scope]'s single thread (Dispatchers.Main in the app). First-session creation is serialized across turns.
 */
class VoiceConversation(
    sessionId: String?,
    private val backend: ChatBackend,
    private val listener: SpeechListening,
    private val speaker: SpeechSpeaking,
    private val audioSession: VoiceAudioSessionControlling,
    private val phrases: VoicePhrases,
    private val scope: CoroutineScope,
    private val silenceTimeoutMs: Long = 1_400,
    private val stallTimeoutMs: Long = 20_000,
    private val bargeInMinimumWords: Int = 2,
    private val reconnectDelayMs: Long = 3_000,
    private val firstSendGraceMs: Long = 15_000,
    /** Called once when a new conversation's session is created. */
    private val onSessionStarted: (String) -> Unit = {},
) {
    private val mutableState = MutableStateFlow(VoiceConversationState(sessionId = sessionId))
    val state: StateFlow<VoiceConversationState> = mutableState.asStateFlow()

    private var phase: VoicePhase
        get() = mutableState.value.phase
        set(value) = mutableState.update { it.copy(phase = value) }
    private var liveTranscript: String
        get() = mutableState.value.liveTranscript
        set(value) = mutableState.update { it.copy(liveTranscript = value) }
    private val isMuted: Boolean get() = mutableState.value.isMuted

    private var nextExchangeId = 0
    private var audioJob: Job? = null
    private var framesJob: Job? = null
    private var listenJob: Job? = null
    private var turnJob: Job? = null
    private var silenceJob: Job? = null
    private var speakJob: Job? = null
    private var watchdogJob: Job? = null
    private var listenGeneration = 0
    private var fruitlessRestarts = 0

    /** Bumped whenever a turn starts or is abandoned, so work from a stale turn can tell and drop out. */
    private var turnToken = 0
    private val firstSessionCreation = Mutex()
    private var questId: String? = null
    private var unclaimedFrames = mutableMapOf<String, Quest>()
    private var chunker = ReplySpeechChunker()
    private var chunkSink: Channel<String>? = null
    private var replyFinished = false
    private var frameCount = 0

    /**
     * Reply text played since the transcript was last cleared (a commit, a stop, a pause, the reply ending), so its
     * echo in the mic is not taken as the user.
     */
    private var echoSpoken = mutableListOf<String>()

    private val isLive: Boolean
        get() = when (phase) {
            VoicePhase.Listening, VoicePhase.Sending, VoicePhase.Streaming, VoicePhase.Speaking -> true
            else -> false
        }

    /** Takes audio focus and starts listening. The screen asks for the microphone permission first. */
    suspend fun start() {
        if (phase != VoicePhase.Idle && phase !is VoicePhase.Failed) return
        if (!listener.hasPermission()) return fail(VoiceConversationError.PERMISSION_DENIED)
        fruitlessRestarts = 0

        audioJob = scope.launch { audioSession.events().collect { handleAudio(it) } }
        try {
            audioSession.activate()
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (refused: Exception) {
            return fail(VoiceConversationError.AUDIO_SESSION_UNAVAILABLE)
        }
        framesJob = scope.launch { followFrames() }
        mutableState.update { it.copy(phase = VoicePhase.Listening, notice = null) }
        beginListening()
    }

    /**
     * Ends the conversation and gives audio focus back. A first send still in flight is let finish (up to
     * [firstSendGraceMs]), so the session the server creates for it is adopted rather than lost.
     */
    suspend fun stop() {
        val firstSend = turnJob?.takeIf { it.isActive && firstSessionCreation.isLocked }
        if (firstSend == null) return tearDown(VoicePhase.Idle)
        tearDown(VoicePhase.Ending, keep = firstSend)
        if (withTimeoutOrNull(firstSendGraceMs) { firstSend.join() } == null) firstSend.cancel()
        phase = VoicePhase.Idle
    }

    /** Tap to interrupt: stops the reply and goes back to listening with a fresh recognizer. */
    suspend fun interrupt() {
        if (phase != VoicePhase.Sending && phase != VoicePhase.Streaming && phase != VoicePhase.Speaking) return
        abandonTurn()
        // Unlike a spoken barge-in, nothing heard so far is the user's next utterance; it is the reply's echo.
        dropTranscript()
        release { listener.stop() }
        beginListening()
    }

    suspend fun setMuted(muted: Boolean) {
        if (muted == isMuted) return
        mutableState.update { it.copy(isMuted = muted) }
        if (muted) {
            silenceJob?.cancel()
            liveTranscript = ""
            listenGeneration += 1
            listenJob?.cancel()
            release { listener.stop() }
        } else if (isLive) {
            beginListening()
        }
    }

    /** Picks the conversation back up after a pause. */
    suspend fun resume() {
        if (phase !is VoicePhase.Paused) return
        try {
            audioSession.activate()
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (refused: Exception) {
            return fail(VoiceConversationError.AUDIO_SESSION_UNAVAILABLE)
        }
        phase = VoicePhase.Listening
        beginListening()
    }

    /** [keep] is a turn left running: the token bump below still stops it from speaking or touching the state. */
    private suspend fun tearDown(final: VoicePhase, keep: Job? = null) {
        turnToken += 1
        listenGeneration += 1
        // May be reached from one of these jobs (a failure inside a turn), so the release below runs NonCancellable.
        listOf(audioJob, framesJob, listenJob, silenceJob, speakJob, watchdogJob, turnJob)
            .forEach { if (it !== keep) it?.cancel() }
        audioJob = null
        framesJob = null
        listenJob = null
        turnJob = null
        silenceJob = null
        speakJob = null
        watchdogJob = null
        chunkSink?.close()
        chunkSink = null
        echoSpoken = mutableListOf()
        mutableState.update { it.copy(phase = final, liveTranscript = "") }
        release {
            listener.stop()
            speaker.stop()
            audioSession.deactivate()
        }
    }

    // Listening

    private suspend fun beginListening() {
        if (isMuted || !isLive) return
        listenGeneration += 1
        val generation = listenGeneration
        listenJob?.cancel()
        val events = try {
            listener.start()
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (unavailable: Exception) {
            if (generation == listenGeneration) fail(VoiceConversationError.RECOGNIZER_UNAVAILABLE)
            return
        }
        // The conversation may have ended, paused or failed while the recognizer was starting.
        if (generation != listenGeneration || !isLive || isMuted) {
            if (generation == listenGeneration) release { listener.stop() }
            return
        }
        listenJob = scope.launch {
            events.collect { handleSpeech(it, generation) }
            // Its own job: restarting the recognizer cancels this one.
            scope.launch { recognizerEnded(generation) }
        }
    }

    private suspend fun handleSpeech(event: SpeechRecognitionEvent, generation: Int) {
        if (generation != listenGeneration) return
        val text = event.text.trim()
        if (text.isEmpty()) return
        fruitlessRestarts = 0
        val heard = if (echoSpoken.isEmpty()) {
            text
        } else {
            SpeechEchoFilter.residual(recognized = text, spoken = echoSpoken, gapTolerance = bargeInMinimumWords)
        }

        when (phase) {
            VoicePhase.Listening -> if (heard.isEmpty()) return
            VoicePhase.Sending, VoicePhase.Streaming, VoicePhase.Speaking -> {
                // Echo of the reply and room noise produce short fragments; a real interruption takes a few words.
                if (heard.split(' ').count { it.isNotEmpty() } < bargeInMinimumWords) return
                // Set before abandonTurn flips to listening, so listening never shows an empty transcript.
                liveTranscript = heard
                abandonTurn()
            }
            else -> return
        }

        liveTranscript = heard
        if (event.isFinal) commit(heard) else armSilenceTimer(heard)
    }

    private fun armSilenceTimer(text: String) {
        silenceJob?.cancel()
        silenceJob = scope.launch {
            delay(silenceTimeoutMs)
            commit(text)
        }
    }

    private suspend fun recognizerEnded(generation: Int) {
        if (generation != listenGeneration || isMuted || !isLive) return
        // A recognition task that ends on its own (a quiet stretch) is replaced. One that keeps ending without
        // hearing anything is broken, not quiet.
        fruitlessRestarts += 1
        if (fruitlessRestarts > MAX_FRUITLESS_RESTARTS) return fail(VoiceConversationError.RECOGNIZER_UNAVAILABLE)
        beginListening()
    }

    // Turn

    private fun commit(text: String) {
        if (phase != VoicePhase.Listening || text.isEmpty()) return
        silenceJob?.cancel()
        echoSpoken = mutableListOf()
        // Invalidates the recognizer this utterance came from, so its ending is not mistaken for a restart.
        listenGeneration += 1
        turnToken += 1
        val token = turnToken
        questId = null
        unclaimedFrames = mutableMapOf()
        chunker = ReplySpeechChunker()
        replyFinished = false
        frameCount = 0
        val exchange = VoiceExchange(nextExchangeId++, userText = text, replyText = "")
        mutableState.update {
            it.copy(
                phase = VoicePhase.Sending,
                liveTranscript = "",
                notice = null,
                exchanges = (it.exchanges + exchange).takeLast(MAX_EXCHANGES),
            )
        }
        // Its own job: commit is reached from the listening and silence jobs, and restarting the recognizer cancels
        // those, which would cancel the in-flight request with them.
        turnJob = scope.launch { runTurn(text, token) }
    }

    private suspend fun runTurn(text: String, token: Int) {
        // A fresh recognizer, so the next utterance does not carry this one's transcript.
        release { listener.stop() }
        beginListening()
        if (token != turnToken) return

        val receipt = try {
            sendInSession(text, token) ?: return
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (failed: Exception) {
            if (token != turnToken) return
            if (failed is ApiException && failed.status == UNAUTHORIZED) return fail(VoiceConversationError.SIGNED_OUT)
            return endTurn(phrases.sendFailed)
        }
        if (receipt is ChatReceipt.Accepted) adoptSession(receipt.sessionId)
        if (token != turnToken) return
        when (receipt) {
            is ChatReceipt.Refused -> endTurn(receipt.message?.takeIf { it.isNotBlank() } ?: refusalNotice(receipt.errorCode))
            is ChatReceipt.Accepted -> {
                questId = receipt.questId
                startSpeaking(token)
                startWatchdog(token, receipt.questId)
                unclaimedFrames[receipt.questId]?.let(::handleFrame)
                unclaimedFrames = mutableMapOf()
            }
        }
    }

    private suspend fun sendInSession(text: String, token: Int): ChatReceipt? {
        val knownSession = mutableState.value.sessionId
        if (knownSession != null) return backend.send(text, knownSession, emptyList())
        // Only the unresolved creation is serialized; known-session barge-in remains immediate.
        return firstSessionCreation.withLock {
            if (token != turnToken) return@withLock null
            val receipt = backend.send(text, mutableState.value.sessionId, emptyList())
            // Identity survives an abandoned turn. Its old text/audio still fail the turn-token check.
            if (receipt is ChatReceipt.Accepted) adoptSession(receipt.sessionId)
            receipt
        }
    }

    private fun adoptSession(session: String?) {
        if (session == null || session == mutableState.value.sessionId) return
        mutableState.update { it.copy(sessionId = session) }
        onSessionStarted(session)
    }

    /** Reads the socket for the whole conversation, reconnecting when it drops; the watchdog covers missed frames. */
    private suspend fun followFrames() {
        while (scope.isActive) {
            try {
                backend.completions().collect { handleFrame(it.quest) }
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (dropped: Exception) {
                // Reconnected below.
            }
            delay(reconnectDelayMs)
        }
    }

    private fun handleFrame(quest: Quest) {
        if (phase != VoicePhase.Sending && phase != VoicePhase.Streaming && phase != VoicePhase.Speaking) return
        if (replyFinished) return
        val current = questId
        if (current == null) {
            // The reply can start before the send's own response arrives.
            unclaimedFrames[quest.id] = quest
            return
        }
        if (quest.id != current) return
        frameCount += 1

        if (quest.pendingAction != null) {
            replyFinished = true
            return finishStream(phrases.needsApproval)
        }
        if (quest.type == "error") {
            replyFinished = true
            return finishStream(quest.reply?.takeIf { it.isNotBlank() } ?: refusalNotice(quest.errorCode))
        }

        val isFinal = quest.status.isTerminal
        val reply = quest.reply.orEmpty()
        if (reply.isNotEmpty()) {
            mutableState.update { state ->
                state.copy(
                    exchanges = state.exchanges.dropLast(1) + state.exchanges.last().copy(replyText = reply),
                    phase = if (state.phase == VoicePhase.Sending) VoicePhase.Streaming else state.phase,
                )
            }
        }
        val sink = chunkSink
        for (chunk in chunker.ingest(reply, isFinal)) {
            if (sink == null) break
            (speaker as? SpeechPrefetching)?.prepare(chunk)
            sink.trySend(chunk)
        }
        if (isFinal) {
            replyFinished = true
            chunkSink?.close()
        }
    }

    /** One serial consumer per turn speaks each chunk in order and ends the turn once the reply is done. */
    private fun startSpeaking(token: Int) {
        val chunks = Channel<String>(Channel.UNLIMITED)
        chunkSink = chunks
        speakJob?.cancel()
        speakJob = scope.launch {
            for (chunk in chunks) {
                if (token != turnToken) return@launch
                if (phase == VoicePhase.Sending || phase == VoicePhase.Streaming) phase = VoicePhase.Speaking
                echoSpoken.add(chunk)
                speaker.speak(chunk)
                if (token == turnToken && phase == VoicePhase.Speaking && !replyFinished) phase = VoicePhase.Streaming
            }
            replyDidFinishSpeaking(token)
        }
    }

    private fun replyDidFinishSpeaking(token: Int) {
        if (token != turnToken) return
        watchdogJob?.cancel()
        if (phase != VoicePhase.Sending && phase != VoicePhase.Streaming && phase != VoicePhase.Speaking) return
        phase = VoicePhase.Listening
        // The recognizer heard the whole reply; a fresh one keeps that transcript out of the next utterance.
        dropTranscript()
        scope.launch {
            if (token != turnToken || phase != VoicePhase.Listening) return@launch
            release { listener.stop() }
            beginListening()
        }
    }

    /** Forgets what the current recognizer heard and ignores the rest of its results. */
    private fun dropTranscript() {
        silenceJob?.cancel()
        liveTranscript = ""
        echoSpoken = mutableListOf()
        listenGeneration += 1
        listenJob?.cancel()
    }

    /** Speaks a short notice and ends the turn: refusals and approvals are heard, not just seen. */
    private fun finishStream(notice: String) {
        mutableState.update { it.copy(notice = notice) }
        val sink = chunkSink
        if (sink != null) {
            (speaker as? SpeechPrefetching)?.prepare(notice)
            sink.trySend(notice)
            sink.close()
        }
    }

    private fun endTurn(notice: String) {
        startSpeaking(turnToken)
        finishStream(notice)
    }

    /** Polls the quest when frames stop arriving (socket dropped mid-reply), so a turn never hangs silently. */
    private fun startWatchdog(token: Int, questId: String) {
        watchdogJob?.cancel()
        watchdogJob = scope.launch {
            var lastSeen = -1
            var stalls = 0
            // Only consecutive silent intervals count against the reply: a long answer that keeps streaming never times out.
            while (stalls < MAX_STALLS) {
                delay(stallTimeoutMs)
                if (token != turnToken || replyFinished) return@launch
                if (frameCount != lastSeen) {
                    lastSeen = frameCount
                    stalls = 0
                    continue
                }
                stalls += 1
                val quest = try {
                    backend.quest(questId)
                } catch (cancelled: CancellationException) {
                    throw cancelled
                } catch (unreachable: Exception) {
                    continue
                }
                handleFrame(quest)
                // Frames injected by this poll are not socket progress.
                lastSeen = frameCount
            }
            if (token == turnToken && !replyFinished) {
                replyFinished = true
                finishStream(phrases.tooSlow)
            }
        }
    }

    /** Drops the turn in flight: stops speech, ignores the rest of its frames and returns to listening. */
    private suspend fun abandonTurn() {
        turnToken += 1
        watchdogJob?.cancel()
        speakJob?.cancel()
        chunkSink?.close()
        chunkSink = null
        questId = null
        mutableState.update { state ->
            val exchanges = if (state.exchanges.isEmpty()) {
                state.exchanges
            } else {
                state.exchanges.dropLast(1) + state.exchanges.last().copy(wasInterrupted = true)
            }
            state.copy(exchanges = exchanges, phase = VoicePhase.Listening)
        }
        release { speaker.stop() }
    }

    private suspend fun handleAudio(event: VoiceAudioEvent) {
        when (event) {
            VoiceAudioEvent.InterruptionBegan -> pause(VoicePauseReason.INTERRUPTED)
            VoiceAudioEvent.OutputRouteLost -> pause(VoicePauseReason.OUTPUT_LOST)
            is VoiceAudioEvent.InterruptionEnded ->
                if (event.shouldResume && phase == VoicePhase.Paused(VoicePauseReason.INTERRUPTED)) resume()
        }
    }

    private suspend fun pause(reason: VoicePauseReason) {
        if (phase == VoicePhase.Idle || phase is VoicePhase.Failed || phase is VoicePhase.Paused) return
        abandonTurn()
        dropTranscript()
        phase = VoicePhase.Paused(reason)
        release { listener.stop() }
    }

    private suspend fun fail(error: VoiceConversationError) = tearDown(VoicePhase.Failed(error))

    /** Releases hardware even when the calling job was just cancelled by the step that called this. */
    private suspend fun release(block: suspend () -> Unit) = withContext(NonCancellable) { block() }

    private fun refusalNotice(errorCode: String?): String = when (errorCode) {
        "insufficient_credits" -> phrases.outOfCredits
        "spend_cap_exceeded" -> phrases.spendCapReached
        else -> phrases.somethingWentWrong
    }

    companion object {
        const val MAX_EXCHANGES = 8
        const val MAX_FRUITLESS_RESTARTS = 3
        const val MAX_STALLS = 6
        private const val UNAUTHORIZED = 401
    }
}
