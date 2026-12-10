package com.bike4mind.app.ui

import android.content.Context
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.Button
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.FilledTonalIconButton
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Text
import androidx.compose.material3.TopAppBar
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.traversalIndex
import androidx.compose.ui.tooling.preview.Preview
import androidx.lifecycle.ViewModel
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.viewModelScope
import androidx.lifecycle.viewmodel.compose.viewModel
import com.bike4mind.app.AppGraph
import com.bike4mind.app.R
import com.bike4mind.app.voice.DeviceSpeechSpeaker
import com.bike4mind.kit.voice.VoiceConversation
import com.bike4mind.kit.voice.VoiceConversationError
import com.bike4mind.kit.voice.VoiceConversationState
import com.bike4mind.kit.voice.VoiceExchange
import com.bike4mind.kit.voice.VoicePauseReason
import com.bike4mind.kit.voice.VoicePhase
import com.bike4mind.kit.voice.VoicePhrases
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.Job
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.flatMapLatest
import kotlinx.coroutines.flow.flowOf
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.launch

/** One hands-free conversation; viewModelScope is Dispatchers.Main.immediate, the thread VoiceConversation needs. */
@OptIn(ExperimentalCoroutinesApi::class)
class VoiceConversationViewModel(
    private val graph: AppGraph,
    private val sessionId: String?,
    private val phrases: VoicePhrases,
    context: Context,
) : ViewModel() {
    private val device = DeviceSpeechSpeaker(context)
    private val conversation = MutableStateFlow<VoiceConversation?>(null)
    private var startJob: Job? = null
    private var closed = false

    /** The session this conversation created, when it started from a new chat. */
    var startedSessionId: String? = null
        private set

    /** The session it created, if any; null until [end] is done. A state, so a screen rebuilt by a rotation still closes. */
    data class Ended(val startedSessionId: String?)

    private val mutableEnded = MutableStateFlow<Ended?>(null)
    val ended: StateFlow<Ended?> = mutableEnded.asStateFlow()

    val state: StateFlow<VoiceConversationState> = conversation
        .flatMapLatest { it?.state ?: flowOf(VoiceConversationState(sessionId = sessionId)) }
        .stateIn(viewModelScope, SharingStarted.Eagerly, VoiceConversationState(sessionId = sessionId))

    /** Starts, or after a failure starts again; the screen has the microphone permission by now. */
    fun start() {
        if (closed || startJob?.isActive == true) return
        startJob = viewModelScope.launch {
            val current = conversation.value ?: graph.voiceConversation(sessionId, device, phrases, viewModelScope) {
                startedSessionId = it
            }
            // Building the conversation suspends; End may have come in meanwhile.
            if (closed) return@launch
            conversation.value = current
            current.start()
        }
    }

    /** Starts the first time only, so a rotation does not restart a conversation that failed or is running. */
    fun open() {
        if (conversation.value == null) start()
    }

    fun setMuted(muted: Boolean) {
        viewModelScope.launch { conversation.value?.setMuted(muted) }
    }

    fun interrupt() {
        viewModelScope.launch { conversation.value?.interrupt() }
    }

    fun resume() {
        viewModelScope.launch { conversation.value?.resume() }
    }

    /**
     * Ends the conversation, then sets [ended]. That waits for a first send still in flight, whose session would
     * otherwise be lost.
     */
    fun end() {
        if (closed) return
        closed = true
        startJob?.cancel()
        viewModelScope.launch {
            conversation.value?.stop()
            device.shutdown()
            mutableEnded.value = Ended(startedSessionId)
        }
    }

    override fun onCleared() {
        // viewModelScope is already cancelled, and the microphone and audio focus must still be given back.
        CoroutineScope(Dispatchers.Main.immediate).launch(NonCancellable) {
            conversation.value?.stop()
            device.shutdown()
        }
    }
}

internal fun voicePhrases(context: Context) = VoicePhrases(
    sendFailed = context.getString(R.string.voice_notice_send_failed),
    needsApproval = context.getString(R.string.voice_notice_needs_approval),
    tooSlow = context.getString(R.string.voice_notice_too_slow),
    outOfCredits = context.getString(R.string.voice_notice_out_of_credits),
    spendCapReached = context.getString(R.string.voice_notice_spend_cap),
    somethingWentWrong = context.getString(R.string.voice_notice_something_wrong),
)

/**
 * The voice screen over a chat. [key] makes each opening a fresh conversation. [onClose] gets the session the
 * conversation created, when the chat had none.
 */
@Composable
fun VoiceConversationRoute(graph: AppGraph, sessionId: String?, key: String, onClose: (startedSessionId: String?) -> Unit) {
    val context = LocalContext.current
    val model = viewModel(key = key) { VoiceConversationViewModel(graph, sessionId, voicePhrases(context), context.applicationContext) }
    val state by model.state.collectAsStateWithLifecycle()
    LaunchedEffect(model) { model.open() }
    val ended by model.ended.collectAsStateWithLifecycle()
    val currentOnClose by rememberUpdatedState(onClose)
    LaunchedEffect(ended) { ended?.let { currentOnClose(it.startedSessionId) } }
    BackHandler { model.end() }
    VoiceConversationScreen(
        state = state,
        onMuted = model::setMuted,
        onStopReply = model::interrupt,
        onResume = model::resume,
        onRetry = model::start,
        onEnd = model::end,
    )
}

/** Stateless: the state indicator, what is being said and heard, then the controls, in that reading order. */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun VoiceConversationScreen(
    state: VoiceConversationState,
    onMuted: (Boolean) -> Unit,
    onStopReply: () -> Unit,
    onResume: () -> Unit,
    onRetry: () -> Unit,
    onEnd: () -> Unit,
    modifier: Modifier = Modifier,
) {
    Scaffold(
        modifier = modifier.testTag("voice-screen"),
        topBar = {
            TopAppBar(
                title = { TopBarTitle(stringResource(R.string.voice_title)) },
                navigationIcon = { TopBarBackButton(onClick = onEnd, modifier = Modifier.testTag("voice-back-btn")) },
            )
        },
    ) { padding ->
        Column(
            modifier = Modifier.fillMaxSize().padding(padding).padding(Spacing.m).readableWidth(),
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.spacedBy(Spacing.m),
        ) {
            PhaseIndicator(state, modifier = Modifier.semantics { traversalIndex = 0f })
            Exchanges(
                exchanges = state.exchanges,
                liveTranscript = state.liveTranscript,
                modifier = Modifier.weight(1f).fillMaxWidth().semantics { traversalIndex = 1f },
            )
            LiveRegionText(state.notice, LiveRegionMode.Polite, style = MaterialTheme.typography.bodyMedium)
            Controls(
                state = state,
                onMuted = onMuted,
                onStopReply = onStopReply,
                onResume = onResume,
                onRetry = onRetry,
                onEnd = onEnd,
                modifier = Modifier.semantics { traversalIndex = 2f },
            )
        }
    }
}

@Composable
private fun PhaseIndicator(state: VoiceConversationState, modifier: Modifier = Modifier) {
    val label = phaseLabel(state)
    val active = state.phase == VoicePhase.Speaking || (state.phase == VoicePhase.Listening && !state.isMuted)
    Column(modifier = modifier, horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(Spacing.s)) {
        Box(
            modifier = Modifier
                .size(Spacing.xxl * 2)
                .background(
                    if (active) MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.surfaceVariant,
                    CircleShape,
                ),
            contentAlignment = Alignment.Center,
        ) {
            Icon(
                painterResource(if (state.isMuted) R.drawable.ic_mic_off else R.drawable.ic_graphic_eq),
                contentDescription = null,
                tint = if (active) MaterialTheme.colorScheme.onPrimary else MaterialTheme.colorScheme.onSurfaceVariant,
            )
        }
        LiveRegionText(
            label,
            LiveRegionMode.Polite,
            style = MaterialTheme.typography.titleMedium,
            modifier = Modifier.semantics { heading() }.testTag("voice-phase"),
        )
    }
}

@Composable
private fun phaseLabel(state: VoiceConversationState): String = when (val phase = state.phase) {
    VoicePhase.Idle -> stringResource(R.string.voice_phase_idle)
    VoicePhase.Ending -> stringResource(R.string.voice_phase_ending)
    VoicePhase.Listening -> stringResource(if (state.isMuted) R.string.voice_phase_muted else R.string.voice_phase_listening)
    VoicePhase.Sending -> stringResource(R.string.voice_phase_sending)
    VoicePhase.Streaming -> stringResource(R.string.voice_phase_streaming)
    VoicePhase.Speaking -> stringResource(R.string.voice_phase_speaking)
    is VoicePhase.Paused -> stringResource(
        when (phase.reason) {
            VoicePauseReason.INTERRUPTED -> R.string.voice_paused_interrupted
            VoicePauseReason.OUTPUT_LOST -> R.string.voice_paused_output_lost
        },
    )
    is VoicePhase.Failed -> stringResource(
        when (phase.error) {
            VoiceConversationError.PERMISSION_DENIED -> R.string.voice_failed_permission
            VoiceConversationError.RECOGNIZER_UNAVAILABLE -> R.string.voice_failed_recognizer
            VoiceConversationError.AUDIO_SESSION_UNAVAILABLE -> R.string.voice_failed_audio
            VoiceConversationError.SIGNED_OUT -> R.string.voice_failed_signed_out
        },
    )
}

@Composable
private fun Exchanges(exchanges: List<VoiceExchange>, liveTranscript: String, modifier: Modifier = Modifier) {
    val list = rememberLazyListState()
    val rows = exchanges.size + if (liveTranscript.isEmpty()) 0 else 1
    LaunchedEffect(rows, exchanges.lastOrNull()?.replyText) {
        if (rows > 0) list.animateScrollToItem(rows - 1)
    }
    LazyColumn(state = list, modifier = modifier.testTag("voice-exchanges"), verticalArrangement = Arrangement.spacedBy(Spacing.m)) {
        items(exchanges, key = { it.id }) { exchange ->
            Column(verticalArrangement = Arrangement.spacedBy(Spacing.xs)) {
                if (exchange.userText.isNotEmpty()) Said(stringResource(R.string.voice_you), exchange.userText)
                if (exchange.replyText.isNotEmpty() || exchange.wasInterrupted) {
                    val reply = if (exchange.wasInterrupted) {
                        "${exchange.replyText} ${stringResource(R.string.voice_interrupted)}".trim()
                    } else {
                        exchange.replyText
                    }
                    Said(stringResource(R.string.voice_assistant), reply)
                }
            }
        }
        if (liveTranscript.isNotEmpty()) {
            item(key = "live") { Said(stringResource(R.string.voice_you), liveTranscript, modifier = Modifier.testTag("voice-live-transcript")) }
        }
    }
}

@Composable
private fun Said(speaker: String, text: String, modifier: Modifier = Modifier) {
    Column(modifier = modifier.fillMaxWidth()) {
        Text(speaker, style = MaterialTheme.typography.labelMedium, color = MaterialTheme.colorScheme.primary)
        Text(text, style = MaterialTheme.typography.bodyLarge)
    }
}

@Composable
private fun Controls(
    state: VoiceConversationState,
    onMuted: (Boolean) -> Unit,
    onStopReply: () -> Unit,
    onResume: () -> Unit,
    onRetry: () -> Unit,
    onEnd: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val phase = state.phase
    Column(modifier = modifier, horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(Spacing.m)) {
        when (phase) {
            is VoicePhase.Paused -> Button(onClick = onResume, modifier = Modifier.testTag("voice-resume-btn")) {
                Text(stringResource(R.string.voice_resume))
            }
            is VoicePhase.Failed -> if (phase.error != VoiceConversationError.SIGNED_OUT) {
                Button(onClick = onRetry, modifier = Modifier.testTag("voice-retry-btn")) { Text(stringResource(R.string.voice_try_again)) }
            }
            else -> Unit
        }
        Row(horizontalArrangement = Arrangement.spacedBy(Spacing.l), verticalAlignment = Alignment.CenterVertically) {
            val live = phase != VoicePhase.Idle && phase != VoicePhase.Ending && phase !is VoicePhase.Failed && phase !is VoicePhase.Paused
            ControlButton(
                icon = if (state.isMuted) R.drawable.ic_mic_off else R.drawable.ic_mic,
                label = stringResource(if (state.isMuted) R.string.voice_unmute else R.string.voice_mute),
                onClick = { onMuted(!state.isMuted) },
                enabled = live,
                tag = "voice-mute-btn",
            )
            ControlButton(
                icon = R.drawable.ic_stop,
                label = stringResource(R.string.voice_stop_reply),
                onClick = onStopReply,
                enabled = phase == VoicePhase.Sending || phase == VoicePhase.Streaming || phase == VoicePhase.Speaking,
                tag = "voice-stop-reply-btn",
            )
            ControlButton(
                icon = R.drawable.ic_close,
                label = stringResource(R.string.voice_end),
                onClick = onEnd,
                enabled = true,
                tag = "voice-end-btn",
            )
        }
    }
}

@Composable
private fun ControlButton(icon: Int, label: String, onClick: () -> Unit, enabled: Boolean, tag: String) {
    Column(horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(Spacing.xs)) {
        FilledTonalIconButton(
            onClick = onClick,
            enabled = enabled,
            modifier = Modifier.size(Spacing.xxl).testTag(tag).semantics { contentDescription = label },
        ) {
            Icon(painterResource(icon), contentDescription = null)
        }
        // The button already carries the label for TalkBack.
        Text(label, style = MaterialTheme.typography.labelSmall, modifier = Modifier.clearAndSetSemantics { })
    }
}

private val previewExchanges = listOf(
    VoiceExchange(0, userText = "What is on my calendar tomorrow", replyText = "You have two meetings tomorrow morning."),
    VoiceExchange(1, userText = "Move the second one", replyText = "Sure. Which time works", wasInterrupted = true),
)

@Preview(showBackground = true)
@Composable
private fun VoiceConversationSpeakingPreview() {
    B4MTheme {
        VoiceConversationScreen(
            state = VoiceConversationState(phase = VoicePhase.Speaking, exchanges = previewExchanges),
            onMuted = {}, onStopReply = {}, onResume = {}, onRetry = {}, onEnd = {},
        )
    }
}

@Preview(showBackground = true)
@Composable
private fun VoiceConversationListeningPreview() {
    B4MTheme {
        VoiceConversationScreen(
            state = VoiceConversationState(phase = VoicePhase.Listening, liveTranscript = "Actually make it after lunch", exchanges = previewExchanges),
            onMuted = {}, onStopReply = {}, onResume = {}, onRetry = {}, onEnd = {},
        )
    }
}

@Preview(showBackground = true)
@Composable
private fun VoiceConversationPausedPreview() {
    B4MTheme {
        VoiceConversationScreen(
            state = VoiceConversationState(phase = VoicePhase.Paused(VoicePauseReason.OUTPUT_LOST), isMuted = true),
            onMuted = {}, onStopReply = {}, onResume = {}, onRetry = {}, onEnd = {},
        )
    }
}

@Preview(showBackground = true)
@Composable
private fun VoiceConversationFailedPreview() {
    B4MTheme {
        VoiceConversationScreen(
            state = VoiceConversationState(phase = VoicePhase.Failed(VoiceConversationError.RECOGNIZER_UNAVAILABLE)),
            onMuted = {}, onStopReply = {}, onResume = {}, onRetry = {}, onEnd = {},
        )
    }
}
