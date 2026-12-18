package com.bike4mind.kit.voice

import com.bike4mind.kit.approvals.PendingActionDecision
import com.bike4mind.kit.approvals.PendingActionOutcome
import com.bike4mind.kit.approvals.PendingActionTarget
import com.bike4mind.kit.chat.ChatBackend
import com.bike4mind.kit.chat.ChatReceipt
import com.bike4mind.kit.networking.ApiException
import com.bike4mind.kit.realtime.RealtimeFrames
import com.bike4mind.kit.sessions.PendingAction
import com.bike4mind.kit.sessions.Quest
import com.bike4mind.kit.sessions.QuestStatus
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.consumeAsFlow
import kotlinx.coroutines.flow.flow
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest

private class FakeListener : SpeechListening {
    var granted = true
    var failStart = false
    var starts = 0
    var stops = 0
    private var current: Channel<SpeechRecognitionEvent>? = null

    override fun hasPermission() = granted

    override suspend fun start(): Flow<SpeechRecognitionEvent> {
        if (failStart) throw IllegalStateException("no recognizer")
        starts += 1
        current?.close()
        return Channel<SpeechRecognitionEvent>(Channel.UNLIMITED).also { current = it }.consumeAsFlow()
    }

    override suspend fun stop() {
        stops += 1
        current?.close()
        current = null
    }

    fun hear(text: String, isFinal: Boolean = false) {
        current!!.trySend(SpeechRecognitionEvent(text, isFinal))
    }

    /** The recognition task ends on its own, as after a quiet stretch. */
    fun endTask() {
        current?.close()
        current = null
    }
}

private class FakeSpeaker : SpeechSpeaking {
    val spoken = mutableListOf<String>()
    var stops = 0

    /** While set, each chunk keeps playing until [finishChunk] or [stop]. */
    var holdPlayback = false
    private var playing: CompletableDeferred<Unit>? = null

    override suspend fun speak(text: String) {
        spoken += text
        if (!holdPlayback) return
        CompletableDeferred<Unit>().also { playing = it }.await()
    }

    override suspend fun stop() {
        stops += 1
        playing?.complete(Unit)
    }

    fun finishChunk() {
        playing?.complete(Unit)
    }
}

private class FakeAudioSession : VoiceAudioSessionControlling {
    val events = MutableSharedFlow<VoiceAudioEvent>(extraBufferCapacity = 8)
    var refuse = false
    var active = false

    override suspend fun activate() {
        if (refuse) throw IllegalStateException("focus refused")
        active = true
    }

    override suspend fun deactivate() {
        active = false
    }

    override fun events(): Flow<VoiceAudioEvent> = events
}

private class FakeBackend : ChatBackend {
    val frames = MutableSharedFlow<RealtimeFrames.StreamedCompletion>(extraBufferCapacity = 16)
    val sent = mutableListOf<Pair<String, String?>>()
    var receipt: ChatReceipt = ChatReceipt.Accepted("q1", "s1")
    var sendFailure: Exception? = null
    var firstSendGate: CompletableDeferred<Unit>? = null
    var polled: Quest? = null
    var completionFailures = 0
    var sendGate: CompletableDeferred<Unit>? = null

    override suspend fun transcript(sessionId: String) = emptyList<Quest>()

    override suspend fun quest(id: String): Quest = polled ?: throw IllegalStateException("not polled")

    override suspend fun send(message: String, sessionId: String?, fileIds: List<String>): ChatReceipt {
        val response = receipt
        sent += message to sessionId
        if (sent.size == 1) firstSendGate?.await()
        sendGate?.await()
        sendFailure?.let { throw it }
        return response
    }

    override suspend fun respond(target: PendingActionTarget, decision: PendingActionDecision): PendingActionOutcome =
        error("unused")

    override fun completions(): Flow<RealtimeFrames.StreamedCompletion> {
        if (completionFailures > 0) {
            completionFailures -= 1
            return flow { throw IllegalStateException("socket dropped") }
        }
        return frames
    }

    fun reply(text: String, status: QuestStatus = QuestStatus.RUNNING, questId: String = "q1", type: String? = null) {
        frames.tryEmit(RealtimeFrames.StreamedCompletion(quest(questId, text, status, type), null))
    }

    fun quest(id: String, reply: String?, status: QuestStatus, type: String? = null, errorCode: String? = null) =
        Quest(id, "s1", null, reply, status, type, errorCode)
}

private val phrases = VoicePhrases(
    sendFailed = "Send failed.",
    needsApproval = "Needs approval.",
    tooSlow = "Too slow.",
    outOfCredits = "Out of credits.",
    spendCapReached = "Spend cap.",
    somethingWentWrong = "Something went wrong.",
)

@OptIn(ExperimentalCoroutinesApi::class)
class VoiceConversationTest {
    private val listener = FakeListener()
    private val speaker = FakeSpeaker()
    private val audio = FakeAudioSession()
    private val backend = FakeBackend()
    private val started = mutableListOf<String>()

    private fun TestScope.conversation(sessionId: String? = "s1") = VoiceConversation(
        sessionId = sessionId,
        backend = backend,
        listener = listener,
        speaker = speaker,
        audioSession = audio,
        phrases = phrases,
        scope = backgroundScope,
        onSessionStarted = { started += it },
    )

    /** Starts listening and says [text] as a final result, then lets the send land. */
    private suspend fun TestScope.say(voice: VoiceConversation, text: String) {
        listener.hear(text, isFinal = true)
        runCurrent()
    }

    @Test
    fun aSpokenTurnIsSentAndItsReplySpokenInChunks() = runTest {
        val voice = conversation()
        voice.start()
        runCurrent()
        assertEquals(VoicePhase.Listening, voice.state.value.phase)
        assertTrue(audio.active)

        say(voice, "What is the capital of France")
        assertEquals(listOf<Pair<String, String?>>("What is the capital of France" to "s1"), backend.sent)

        backend.reply("The capital of France is Paris. It")
        runCurrent()
        backend.reply("The capital of France is Paris. It sits on the Seine.", QuestStatus.DONE)
        runCurrent()

        assertEquals(listOf("The capital of France is Paris.", "It sits on the Seine."), speaker.spoken)
        assertEquals(VoicePhase.Listening, voice.state.value.phase)
        val exchange = voice.state.value.exchanges.single()
        assertEquals("What is the capital of France", exchange.userText)
        assertEquals("The capital of France is Paris. It sits on the Seine.", exchange.replyText)
    }

    @Test
    fun aPauseInSpeechCommitsTheUtterance() = runTest {
        val voice = conversation()
        voice.start()
        runCurrent()
        listener.hear("Tell me a joke")
        runCurrent()
        assertEquals("Tell me a joke", voice.state.value.liveTranscript)
        advanceTimeBy(1_399)
        runCurrent()
        assertTrue(backend.sent.isEmpty())
        advanceTimeBy(2)
        runCurrent()
        assertEquals(listOf<Pair<String, String?>>("Tell me a joke" to "s1"), backend.sent)
    }

    @Test
    fun aNewChatLearnsItsSessionFromTheFirstReceipt() = runTest {
        backend.receipt = ChatReceipt.Accepted("q1", "s9")
        val voice = conversation(sessionId = null)
        voice.start()
        runCurrent()
        say(voice, "Hello there friend")
        assertEquals(listOf<Pair<String, String?>>("Hello there friend" to null), backend.sent)
        assertEquals("s9", voice.state.value.sessionId)
        assertEquals(listOf("s9"), started)
    }

    @Test
    fun aRecognizerThatCannotStartFailsTheConversation() = runTest {
        listener.failStart = true
        val voice = conversation()
        voice.start()
        runCurrent()
        assertEquals(VoicePhase.Failed(VoiceConversationError.RECOGNIZER_UNAVAILABLE), voice.state.value.phase)
        assertTrue(!audio.active)
    }

    @Test
    fun theReplyIsStillSpokenAfterTheSocketDropsAndReconnects() = runTest {
        backend.completionFailures = 1
        val voice = conversation()
        voice.start()
        runCurrent()
        say(voice, "What is the capital of France")
        advanceTimeBy(3_001)
        runCurrent()
        backend.reply("The capital of France is Paris.", QuestStatus.DONE)
        runCurrent()
        assertEquals(listOf("The capital of France is Paris."), speaker.spoken)
    }

    @Test
    fun aTurnStoppedWhileSendingStillAdoptsTheSessionItCreated() = runTest {
        backend.receipt = ChatReceipt.Accepted("q1", "s9")
        backend.sendGate = CompletableDeferred()
        val voice = conversation(sessionId = null)
        voice.start()
        runCurrent()
        say(voice, "Hello there friend")
        voice.interrupt()
        backend.sendGate!!.complete(Unit)
        runCurrent()
        assertEquals("s9", voice.state.value.sessionId)
        assertEquals(listOf("s9"), started)
    }

    @Test
    fun firstSessionReceiptSurvivesBargeInWithoutSpeakingItsAbandonedReply() = runTest {
        val gate = CompletableDeferred<Unit>()
        backend.firstSendGate = gate
        val voice = conversation(sessionId = null)
        try {
            voice.start()
            runCurrent()
            say(voice, "First question please")
            backend.receipt = ChatReceipt.Accepted("q2", "s1")
            say(voice, "Second question instead")
            assertEquals(listOf<Pair<String, String?>>("First question please" to null), backend.sent)
            backend.reply("The abandoned answer.", QuestStatus.DONE, questId = "q1")
            runCurrent()
            gate.complete(Unit)
            runCurrent()
            assertEquals(listOf("First question please" to null, "Second question instead" to "s1"), backend.sent)
            assertEquals("s1", voice.state.value.sessionId)
            assertEquals(listOf("s1"), started)
            backend.reply("The abandoned answer.", QuestStatus.DONE, questId = "q1")
            backend.reply("The current answer.", QuestStatus.DONE, questId = "q2")
            runCurrent()
            assertEquals(listOf("The current answer."), speaker.spoken)
            assertEquals("", voice.state.value.exchanges.first().replyText)
            assertTrue(voice.state.value.exchanges.first().wasInterrupted)
        } finally {
            gate.complete(Unit)
            runCurrent()
            voice.stop()
        }
    }

    @Test
    fun knownSessionBargeInDoesNotWaitForAnOldSendReceipt() = runTest {
        val gate = CompletableDeferred<Unit>()
        backend.firstSendGate = gate
        val voice = conversation(sessionId = "s1")
        try {
            voice.start()
            runCurrent()
            say(voice, "First question please")
            backend.receipt = ChatReceipt.Accepted("q2", "s1")
            say(voice, "Second question instead")
            assertEquals(listOf<Pair<String, String?>>("First question please" to "s1", "Second question instead" to "s1"), backend.sent)
            gate.complete(Unit)
            runCurrent()
            backend.reply("The abandoned answer.", QuestStatus.DONE, questId = "q1")
            backend.reply("The current answer.", QuestStatus.DONE, questId = "q2")
            runCurrent()
            assertEquals(listOf("The current answer."), speaker.spoken)
        } finally {
            gate.complete(Unit)
            runCurrent()
            voice.stop()
        }
    }

    @Test
    fun talkingOverTheReplyInterruptsIt() = runTest {
        speaker.holdPlayback = true
        val voice = conversation()
        voice.start()
        runCurrent()
        say(voice, "Read me a long story")
        backend.reply("Once upon a time there was a fox. ")
        runCurrent()
        assertEquals(VoicePhase.Speaking, voice.state.value.phase)

        // The reply's own echo is not the user.
        listener.hear("once upon a time there")
        runCurrent()
        assertEquals(VoicePhase.Speaking, voice.state.value.phase)

        listener.hear("once upon a time there wait stop please")
        runCurrent()
        assertEquals(VoicePhase.Listening, voice.state.value.phase)
        assertEquals("wait stop please", voice.state.value.liveTranscript)
        assertTrue(voice.state.value.exchanges.last().wasInterrupted)
        assertTrue(speaker.stops > 0)
    }

    @Test
    fun aSingleStrayWordDoesNotInterrupt() = runTest {
        speaker.holdPlayback = true
        val voice = conversation()
        voice.start()
        runCurrent()
        say(voice, "Read me a long story")
        backend.reply("Once upon a time there was a fox. ")
        runCurrent()
        listener.hear("hmm")
        runCurrent()
        assertEquals(VoicePhase.Speaking, voice.state.value.phase)
    }

    @Test
    fun tappingStopReturnsToListeningWithoutKeepingTheEcho() = runTest {
        speaker.holdPlayback = true
        val voice = conversation()
        voice.start()
        runCurrent()
        say(voice, "Read me a long story")
        backend.reply("Once upon a time there was a fox. ")
        runCurrent()
        val startsBefore = listener.starts

        voice.interrupt()
        runCurrent()
        assertEquals(VoicePhase.Listening, voice.state.value.phase)
        assertEquals("", voice.state.value.liveTranscript)
        assertTrue(listener.starts > startsBefore, "a fresh recognizer")

        // Frames for the abandoned reply are ignored.
        backend.reply("Once upon a time there was a fox. It ran far away.", QuestStatus.DONE)
        runCurrent()
        assertEquals(listOf("Once upon a time there was a fox."), speaker.spoken)
    }

    @Test
    fun muteStopsListeningUntilUnmuted() = runTest {
        val voice = conversation()
        voice.start()
        runCurrent()
        listener.hear("Tell me about")
        runCurrent()
        voice.setMuted(true)
        assertTrue(voice.state.value.isMuted)
        assertEquals("", voice.state.value.liveTranscript)
        val starts = listener.starts
        // What was heard before muting is not sent once the pause would have committed it.
        advanceTimeBy(5_000)
        runCurrent()
        assertTrue(backend.sent.isEmpty())
        assertEquals(starts, listener.starts)
        voice.setMuted(false)
        runCurrent()
        assertEquals(starts + 1, listener.starts)
    }

    @Test
    fun aRefusedSendIsSpoken() = runTest {
        backend.receipt = ChatReceipt.Refused("insufficient_credits", null)
        val voice = conversation()
        voice.start()
        runCurrent()
        say(voice, "Draw me a picture")
        runCurrent()
        assertEquals(listOf("Out of credits."), speaker.spoken)
        assertEquals("Out of credits.", voice.state.value.notice)
        assertEquals(VoicePhase.Listening, voice.state.value.phase)
    }

    @Test
    fun aFailedSendIsSpokenAndASignedOutOneEndsTheConversation() = runTest {
        backend.sendFailure = java.io.IOException("offline")
        val voice = conversation()
        voice.start()
        runCurrent()
        say(voice, "Are you there")
        runCurrent()
        assertEquals(listOf("Send failed."), speaker.spoken)

        backend.sendFailure = ApiException(401)
        say(voice, "Are you there now")
        runCurrent()
        assertEquals(VoicePhase.Failed(VoiceConversationError.SIGNED_OUT), voice.state.value.phase)
        assertTrue(!audio.active)
    }

    @Test
    fun anApprovalIsAnnouncedInsteadOfWaitedOn() = runTest {
        val voice = conversation()
        voice.start()
        runCurrent()
        say(voice, "Send the email to the team")
        val parked = backend.quest("q1", "Drafting it now.", QuestStatus.RUNNING)
            .copy(pendingAction = PendingAction("send_email", emptyMap(), 1L))
        backend.frames.tryEmit(RealtimeFrames.StreamedCompletion(parked, null))
        runCurrent()
        assertEquals(listOf("Needs approval."), speaker.spoken)
    }

    @Test
    fun anErrorTurnSpeaksTheServerMessage() = runTest {
        val voice = conversation()
        voice.start()
        runCurrent()
        say(voice, "Do the thing please")
        backend.reply("The model is unavailable right now.", QuestStatus.STOPPED, type = "error")
        runCurrent()
        assertEquals(listOf("The model is unavailable right now."), speaker.spoken)
    }

    @Test
    fun framesThatArriveBeforeTheReceiptAreKept() = runTest {
        val voice = conversation()
        voice.start()
        runCurrent()
        backend.sendGate = CompletableDeferred()
        say(voice, "What time is it")
        // The whole reply lands while the send is still in flight, so the quest id is not known yet.
        backend.reply("It is a quarter past three in the afternoon.", QuestStatus.DONE)
        runCurrent()
        assertTrue(speaker.spoken.isEmpty())
        backend.sendGate!!.complete(Unit)
        runCurrent()
        assertEquals(listOf("It is a quarter past three in the afternoon."), speaker.spoken)
    }

    @Test
    fun aStalledReplyIsPolledAndThenGivenUpOn() = runTest {
        val voice = conversation()
        voice.start()
        runCurrent()
        say(voice, "Think about this one")
        backend.polled = backend.quest("q1", "Here is the polled answer, in full.", QuestStatus.DONE)
        // The first interval sees no frames since the start; the second poll settles it.
        advanceTimeBy(40_001)
        runCurrent()
        assertEquals(listOf("Here is the polled answer, in full."), speaker.spoken)

        speaker.spoken.clear()
        backend.polled = null
        say(voice, "And another question")
        advanceTimeBy(20_000L * (VoiceConversation.MAX_STALLS + 1) + 1)
        runCurrent()
        assertEquals(listOf("Too slow."), speaker.spoken)
    }

    @Test
    fun aRecognizerThatKeepsEndingWithoutHearingAnythingFails() = runTest {
        val voice = conversation()
        voice.start()
        runCurrent()
        repeat(VoiceConversation.MAX_FRUITLESS_RESTARTS) {
            listener.endTask()
            runCurrent()
            assertEquals(VoicePhase.Listening, voice.state.value.phase)
        }
        listener.endTask()
        runCurrent()
        assertEquals(VoicePhase.Failed(VoiceConversationError.RECOGNIZER_UNAVAILABLE), voice.state.value.phase)
    }

    @Test
    fun startingFailsWithoutPermissionOrFocus() = runTest {
        listener.granted = false
        val voice = conversation()
        voice.start()
        assertEquals(VoicePhase.Failed(VoiceConversationError.PERMISSION_DENIED), voice.state.value.phase)

        listener.granted = true
        audio.refuse = true
        voice.start()
        assertEquals(VoicePhase.Failed(VoiceConversationError.AUDIO_SESSION_UNAVAILABLE), voice.state.value.phase)
    }

    @Test
    fun focusLossPausesAndItsReturnResumes() = runTest {
        val voice = conversation()
        voice.start()
        runCurrent()
        audio.events.tryEmit(VoiceAudioEvent.InterruptionBegan)
        runCurrent()
        assertEquals(VoicePhase.Paused(VoicePauseReason.INTERRUPTED), voice.state.value.phase)
        audio.events.tryEmit(VoiceAudioEvent.InterruptionEnded(shouldResume = true))
        runCurrent()
        assertEquals(VoicePhase.Listening, voice.state.value.phase)
    }

    @Test
    fun losingHeadphonesWaitsForTheUser() = runTest {
        val voice = conversation()
        voice.start()
        runCurrent()
        audio.events.tryEmit(VoiceAudioEvent.OutputRouteLost)
        runCurrent()
        audio.events.tryEmit(VoiceAudioEvent.InterruptionEnded(shouldResume = true))
        runCurrent()
        assertEquals(VoicePhase.Paused(VoicePauseReason.OUTPUT_LOST), voice.state.value.phase)
        voice.resume()
        runCurrent()
        assertEquals(VoicePhase.Listening, voice.state.value.phase)
    }

    @Test
    fun endingDuringTheFirstSendWaitsForTheSessionItCreates() = runTest {
        backend.receipt = ChatReceipt.Accepted("q1", "s9")
        backend.sendGate = CompletableDeferred()
        val voice = conversation(sessionId = null)
        voice.start()
        runCurrent()
        say(voice, "Hello there friend")

        val ending = launch { voice.stop() }
        runCurrent()
        assertEquals(VoicePhase.Ending, voice.state.value.phase)
        assertTrue(!audio.active)

        backend.sendGate!!.complete(Unit)
        runCurrent()
        assertTrue(ending.isCompleted)
        assertEquals(VoicePhase.Idle, voice.state.value.phase)
        assertEquals("s9", voice.state.value.sessionId)
        assertEquals(listOf("s9"), started)
        assertTrue(speaker.spoken.isEmpty())
    }

    @Test
    fun endingGivesUpOnAFirstSendThatNeverAnswers() = runTest {
        backend.sendGate = CompletableDeferred()
        val voice = conversation(sessionId = null)
        voice.start()
        runCurrent()
        say(voice, "Hello there friend")

        val ending = launch { voice.stop() }
        advanceTimeBy(15_001)
        runCurrent()
        assertTrue(ending.isCompleted)
        assertEquals(VoicePhase.Idle, voice.state.value.phase)
        assertNull(voice.state.value.sessionId)
    }

    @Test
    fun endingInAKnownSessionDoesNotWaitForTheSend() = runTest {
        backend.sendGate = CompletableDeferred()
        val voice = conversation()
        voice.start()
        runCurrent()
        say(voice, "Hello there friend")
        voice.stop()
        assertEquals(VoicePhase.Idle, voice.state.value.phase)
    }

    @Test
    fun stoppingWhileSpeakingSilencesTheReply() = runTest {
        speaker.holdPlayback = true
        val voice = conversation()
        voice.start()
        runCurrent()
        say(voice, "Tell me a long story")
        backend.reply("Once upon a time there was a fox. It ran far away.", QuestStatus.DONE)
        runCurrent()
        assertEquals(VoicePhase.Speaking, voice.state.value.phase)

        voice.stop()
        runCurrent()
        assertEquals(VoicePhase.Idle, voice.state.value.phase)
        assertTrue(speaker.stops > 0)
        assertTrue(!audio.active)
        assertEquals(listOf("Once upon a time there was a fox."), speaker.spoken)
    }

    @Test
    fun onlyTheLatestExchangesAreKept() = runTest {
        val voice = conversation()
        voice.start()
        runCurrent()
        repeat(VoiceConversation.MAX_EXCHANGES + 1) { turn ->
            say(voice, "Question number $turn")
            backend.reply("Answer $turn.", QuestStatus.DONE)
            runCurrent()
        }
        val exchanges = voice.state.value.exchanges
        assertEquals(VoiceConversation.MAX_EXCHANGES, exchanges.size)
        assertEquals("Question number 1", exchanges.first().userText)
    }

    @Test
    fun refusalsSpeakTheServerMessageOrTheNoticeForTheirCode() = runTest {
        val voice = conversation()
        voice.start()
        runCurrent()
        backend.receipt = ChatReceipt.Refused("spend_cap_exceeded", null)
        say(voice, "Draw me a picture")
        backend.receipt = ChatReceipt.Refused("something_new", " ")
        say(voice, "Draw me another one")
        backend.receipt = ChatReceipt.Refused("something_new", "That model is retired.")
        say(voice, "Draw me a third one")
        runCurrent()
        assertEquals(listOf("Spend cap.", "Something went wrong.", "That model is retired."), speaker.spoken)
    }

    @Test
    fun aBlankErrorFrameSpeaksTheNoticeForItsCode() = runTest {
        val voice = conversation()
        voice.start()
        runCurrent()
        say(voice, "Do the thing please")
        val failed = backend.quest("q1", " ", QuestStatus.STOPPED, type = "error", errorCode = "insufficient_credits")
        backend.frames.tryEmit(RealtimeFrames.StreamedCompletion(failed, null))
        runCurrent()
        assertEquals(listOf("Out of credits."), speaker.spoken)
    }

    @Test
    fun focusThatReturnsWithoutLeaveToResumeStaysPaused() = runTest {
        val voice = conversation()
        voice.start()
        runCurrent()
        audio.events.tryEmit(VoiceAudioEvent.InterruptionBegan)
        runCurrent()
        audio.events.tryEmit(VoiceAudioEvent.InterruptionEnded(shouldResume = false))
        runCurrent()
        assertEquals(VoicePhase.Paused(VoicePauseReason.INTERRUPTED), voice.state.value.phase)
    }

    @Test
    fun stoppingReleasesEverything() = runTest {
        val voice = conversation()
        voice.start()
        runCurrent()
        voice.stop()
        assertEquals(VoicePhase.Idle, voice.state.value.phase)
        assertTrue(!audio.active)
        assertTrue(listener.stops > 0)
        assertNull(voice.state.value.notice)
    }
}
