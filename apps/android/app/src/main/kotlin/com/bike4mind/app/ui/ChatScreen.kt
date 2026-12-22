package com.bike4mind.app.ui

import android.Manifest
import android.content.res.Configuration
import android.content.pm.PackageManager
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.FilledIconButton
import androidx.compose.material3.FilterChip
import androidx.compose.material3.Icon
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TopAppBar
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.layout.Layout
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.text.TextRange
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.TextFieldValue
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.tooling.preview.Preview
import androidx.compose.ui.unit.Constraints
import androidx.compose.ui.unit.dp
import androidx.core.content.ContextCompat
import androidx.lifecycle.ViewModel
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.viewModelScope
import androidx.lifecycle.viewmodel.compose.viewModel
import com.bike4mind.app.AppGraph
import com.bike4mind.app.R
import com.bike4mind.app.capture.PickedFile
import com.bike4mind.kit.approvals.PendingActionDecision
import com.bike4mind.kit.capture.CaptureFailure
import com.bike4mind.kit.capture.ComposerAttachment
import com.bike4mind.kit.capture.readyFileIds
import com.bike4mind.kit.chat.ChatError
import com.bike4mind.kit.chat.ChatState
import com.bike4mind.kit.chat.FailedSend
import com.bike4mind.kit.feedback.Haptic
import com.bike4mind.kit.sessions.PendingAction
import com.bike4mind.kit.sessions.Quest
import com.bike4mind.kit.sessions.QuestStatus
import com.bike4mind.kit.sessions.TranscriptExporter

class ChatViewModel(graph: AppGraph, sessionId: String?) : ViewModel() {
    val controller = graph.chat(sessionId, viewModelScope).also { it.start() }
    val transcript = TranscriptExporter(viewModelScope) { graph.sessions.transcriptExport(it) }
    val attachments = graph.composerAttachments(viewModelScope)
    val dictation = graph.dictation(viewModelScope)
    internal val startedSession = StartedSessionLatch()

    override fun onCleared() {
        controller.stop()
        dictation.cancel()
        attachments.clear()
    }
}

/** Hands out the session a new chat's first message created once per chat, however often the screen re-enters composition. */
internal class StartedSessionLatch {
    private var reported: String? = null

    fun take(requested: String?, created: String?): String? =
        created?.takeIf { requested == null && it != reported }?.also { reported = it }
}

/**
 * [composeDraft] non-null (a launcher shortcut) fills the composer and focuses it; nothing is sent until send.
 * [showBack] is false beside the chats list, where back has nowhere to go. [onSessionStarted] gets the id the
 * first message of a new chat ([sessionId] null) created.
 */
@Composable
fun ChatRoute(
    graph: AppGraph,
    sessionId: String?,
    onBack: () -> Unit,
    modifier: Modifier = Modifier,
    composeDraft: String? = null,
    showBack: Boolean = true,
    onSessionStarted: (String) -> Unit = {},
) {
    // Scoped by AppRoot's ScreenScope: cleared (and the controller stopped) when this chat closes.
    val model = viewModel { ChatViewModel(graph, sessionId) }
    val state by model.controller.state.collectAsStateWithLifecycle()
    val attachments by model.attachments.state.collectAsStateWithLifecycle()
    val dictation by model.dictation.state.collectAsStateWithLifecycle()
    val transcriptBusy by model.transcript.busy.collectAsStateWithLifecycle()
    val transcriptResult by model.transcript.result.collectAsStateWithLifecycle()
    var draft by rememberSaveable(stateSaver = TextFieldValue.Saver) { mutableStateOf(caretAtEnd(composeDraft.orEmpty())) }
    // Saved so a rotation does not pull the keyboard back up after the user dismissed it.
    var focusComposer by rememberSaveable { mutableStateOf(composeDraft != null) }
    val composer = remember { FocusRequester() }
    LaunchedEffect(focusComposer) {
        if (focusComposer) {
            composer.requestFocus()
            focusComposer = false
        }
    }
    var problem by remember { mutableStateOf<String?>(null) }
    val messageActions = rememberMessageActions(onProblem = { problem = it })
    val transcriptFailed = stringResource(R.string.transcript_load_failed)
    val transcriptShareTitle = stringResource(R.string.transcript_share)
    LaunchedEffect(transcriptResult) {
        val result = transcriptResult ?: return@LaunchedEffect
        when (result) {
            is TranscriptExporter.Result.Ready ->
                if (result.share) messageActions.share(result.text, transcriptShareTitle) else messageActions.copy(result.text)
            TranscriptExporter.Result.Failed -> problem = transcriptFailed
        }
        model.transcript.consume(result)
    }
    var offeredScan by remember { mutableStateOf<Pair<PickedFile, String>?>(null) }
    var handoff by remember { mutableStateOf<Pair<PickedFile, String>?>(null) }
    val haptics = LocalHapticFeedback.current
    PlayHaptic(state.haptic)
    val fileIds = attachments.readyFileIds()
    val attachedMessage = stringResource(R.string.capture_attached_message, attachments.joinToString(", ") { it.name })

    val started by rememberUpdatedState(onSessionStarted)
    LaunchedEffect(state.sessionId) {
        model.startedSession.take(requested = sessionId, created = state.sessionId)?.let(started)
    }

    // Above the voice branch, so a return from voice with no new rows keeps the transcript where it was.
    val list = rememberLazyListState()
    val rows = state.turns.size + state.failedSends.size
    LaunchedEffect(rows) {
        if (rows > 0) list.animateScrollToItem(rows - 1)
    }

    // Counts openings, so each gets a fresh conversation (VoiceConversationRoute's view model key).
    var voiceOpenings by rememberSaveable { mutableIntStateOf(0) }
    var voiceOpen by rememberSaveable { mutableStateOf(false) }
    val context = LocalContext.current
    val voicePermissionDenied = stringResource(R.string.voice_failed_permission)
    val voiceMicrophone = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
        if (granted) {
            voiceOpenings += 1
            voiceOpen = true
        } else {
            problem = voicePermissionDenied
        }
    }
    if (voiceOpen) {
        VoiceConversationRoute(graph, sessionId = state.sessionId, key = "voice-$voiceOpenings") { startedSessionId ->
            voiceOpen = false
            model.controller.reload(startedSessionId)
        }
        return
    }

    DictationDialog(
        state = dictation,
        onDone = { model.dictation.finish { text -> draft = caretAtEnd(if (draft.text.isBlank()) text else "${draft.text} $text") } },
        onCancel = model.dictation::cancel,
        onDismissFailure = model.dictation::dismissFailure,
    )

    ChatScreen(
        state = state,
        attachments = attachments,
        draft = draft,
        onDraftChange = { draft = it },
        newChat = sessionId == null && state.sessionId == null,
        problem = problem,
        transcriptBusy = transcriptBusy,
        canStartAgentRun = model.controller.canStartAgentRun(state),
        messageActions = messageActions,
        onBack = onBack,
        onVoice = {
            problem = null
            val allowed = ContextCompat.checkSelfPermission(context, Manifest.permission.RECORD_AUDIO) ==
                PackageManager.PERMISSION_GRANTED
            if (allowed) {
                voiceOpenings += 1
                voiceOpen = true
            } else {
                voiceMicrophone.launch(Manifest.permission.RECORD_AUDIO)
            }
        },
        onCopyTranscript = { id -> model.transcript.export(id, share = false) },
        onShareTranscript = { id -> model.transcript.export(id, share = true) },
        onRetryTurn = { turnId ->
            haptics.perform(Haptic.TAP)
            model.controller.retryTurn(turnId)
        },
        onRespond = { turnId, action, decision -> model.controller.respond(turnId, action, decision) },
        onRetrySend = { failedId ->
            haptics.perform(Haptic.TAP)
            model.controller.retry(failedId)
        },
        onRemoveAttachment = model.attachments::remove,
        onRetryAttachment = model.attachments::retry,
        onToggleAgentRun = { model.controller.setSendsAsAgentRun(!state.sendsAsAgentRun) },
        onSend = {
            // A turn needs words; files sent on their own go out named.
            val message = draft.text.ifBlank { attachedMessage }
            val sentFileIds = fileIds.orEmpty()
            haptics.perform(Haptic.TAP)
            model.controller.send(message, sentFileIds) { model.attachments.clear(sentFileIds) }
            draft = TextFieldValue()
        },
        attachMenu = {
            AttachMenu(
                onPicked = { picked ->
                    problem = null
                    model.attachments.add(picked.file, picked.name, picked.mimeType)
                },
                onDictate = {
                    problem = null
                    model.dictation.start()
                },
                onProblem = { problem = it },
                enabled = !state.sending,
                onScanned = { picked, text -> offeredScan = picked to text },
            )
        },
        modifier = modifier,
        showBack = showBack,
        composerFocus = composer,
        listState = list,
    )
    offeredScan?.let { (picked, text) ->
        AlertDialog(
            onDismissRequest = { offeredScan = null },
            title = { Text(stringResource(R.string.capture_handoff_title)) },
            text = { Text(stringResource(R.string.capture_handoff_message)) },
            confirmButton = {
                TextButton(
                    onClick = {
                        offeredScan = null
                        handoff = picked to text
                    },
                    modifier = Modifier.testTag("capture-handoff-btn"),
                ) { Text(stringResource(R.string.capture_handoff)) }
            },
            dismissButton = {
                TextButton(
                    onClick = {
                        offeredScan = null
                        model.attachments.add(picked.file, picked.name, picked.mimeType)
                    },
                    modifier = Modifier.testTag("capture-scan-attach-btn"),
                ) { Text(stringResource(R.string.capture_handoff_attach)) }
            },
        )
    }
    handoff?.let { (picked, text) ->
        val controller = remember(picked) { graph.obligationHandoff() }
        ObligationConfirmSheet(controller, picked.file, text, onClose = { handoff = null })
    }
}

/**
 * The transcript, its failed sends and the composer. [newChat] titles a chat that has no session yet;
 * [attachMenu] is the composer's attach control, a slot because it registers activity-result launchers.
 * [listState] comes from ChatRoute, which also scrolls it to each new row.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun ChatScreen(
    state: ChatState,
    attachments: List<ComposerAttachment>,
    draft: TextFieldValue,
    onDraftChange: (TextFieldValue) -> Unit,
    newChat: Boolean,
    problem: String?,
    transcriptBusy: Boolean,
    canStartAgentRun: Boolean,
    messageActions: MessageActions,
    onBack: () -> Unit,
    onVoice: () -> Unit,
    onCopyTranscript: (String) -> Unit,
    onShareTranscript: (String) -> Unit,
    onRetryTurn: (String) -> Unit,
    onRespond: (String, PendingAction, PendingActionDecision) -> Unit,
    onRetrySend: (String) -> Unit,
    onRemoveAttachment: (String) -> Unit,
    onRetryAttachment: (String) -> Unit,
    onToggleAgentRun: () -> Unit,
    onSend: () -> Unit,
    attachMenu: @Composable () -> Unit,
    modifier: Modifier = Modifier,
    showBack: Boolean = true,
    composerFocus: FocusRequester = remember { FocusRequester() },
    listState: LazyListState = rememberLazyListState(),
) {
    Scaffold(
        modifier = modifier,
        topBar = {
            TopAppBar(
                title = { TopBarTitle(stringResource(if (newChat) R.string.chat_title_new else R.string.chat_title)) },
                navigationIcon = {
                    if (showBack) TopBarBackButton(onClick = onBack, modifier = Modifier.testTag("chat-back-btn"))
                },
                actions = {
                    TopBarIconButton(
                        R.drawable.ic_graphic_eq,
                        stringResource(R.string.voice_open),
                        onClick = onVoice,
                        modifier = Modifier.testTag("chat-voice-btn"),
                        enabled = !state.sending,
                    )
                    state.sessionId?.let { id ->
                        ChatOverflowMenu(
                            busy = transcriptBusy,
                            onCopy = { onCopyTranscript(id) },
                            onShare = { onShareTranscript(id) },
                        )
                    }
                },
            )
        },
    ) { padding ->
        Column(modifier = Modifier.fillMaxSize().padding(padding).imePadding().readableWidth()) {
            if (state.loading) LinearProgressIndicator(modifier = Modifier.fillMaxWidth())
            LazyColumn(
                state = listState,
                modifier = Modifier.weight(1f).fillMaxWidth(),
                verticalArrangement = Arrangement.spacedBy(Spacing.m),
            ) {
                items(state.turns, key = { it.id }) { turn ->
                    Turn(turn, state, actions = messageActions, onRetry = { onRetryTurn(turn.id) }) { action, decision ->
                        onRespond(turn.id, action, decision)
                    }
                }
                items(state.failedSends, key = { it.id }) { failed ->
                    FailedSendRow(failed, retryEnabled = !state.sending) { onRetrySend(failed.id) }
                }
            }
            LiveRegionText(
                state.statusMessage,
                LiveRegionMode.Polite,
                style = MaterialTheme.typography.labelMedium,
                modifier = Modifier.padding(horizontal = Spacing.m),
            )
            LiveRegionText(
                state.error?.let { error ->
                    when (error) {
                        is ChatError.Refused -> error.message ?: stringResource(R.string.chat_refused, error.errorCode ?: stringResource(R.string.chat_refused_unknown))
                        is ChatError.Failed -> error.message
                    }
                },
                LiveRegionMode.Assertive,
                color = MaterialTheme.colorScheme.error,
                modifier = Modifier.padding(horizontal = Spacing.m),
            )
            LiveRegionText(
                problem,
                LiveRegionMode.Assertive,
                color = MaterialTheme.colorScheme.error,
                modifier = Modifier.padding(horizontal = Spacing.m),
            )
            // The agent-executions route takes no files (ChatController refuses the same send).
            val agentRunWithFiles = state.sendsAsAgentRun && attachments.isNotEmpty()
            LiveRegionText(
                if (agentRunWithFiles) stringResource(R.string.chat_agent_no_attachments) else null,
                LiveRegionMode.Assertive,
                color = MaterialTheme.colorScheme.error,
                modifier = Modifier.padding(horizontal = Spacing.m).testTag("chat-composer-agent-no-attachments"),
            )
            AttachmentList(attachments, onRemove = onRemoveAttachment, onRetry = onRetryAttachment)
            ComposerBar(tools = {
                attachMenu()
                // An agent run reports progress in its notification (push/AgentRunNotifications.kt), not here.
                if (canStartAgentRun) {
                    FilterChip(
                        selected = state.sendsAsAgentRun,
                        onClick = onToggleAgentRun,
                        label = { Text(stringResource(R.string.chat_agent_toggle)) },
                        modifier = Modifier.testTag("chat-composer-agent-toggle"),
                    )
                }
            }) {
                ComposerInput(
                    draft = draft,
                    onDraftChange = onDraftChange,
                    placeholder = stringResource(if (state.sendsAsAgentRun) R.string.chat_agent_placeholder else R.string.chat_message_placeholder),
                    canSend = composerCanSend(
                        sending = state.sending,
                        agentRunWithFiles = agentRunWithFiles,
                        filesReady = attachments.readyFileIds() != null,
                        draft = draft.text,
                        hasAttachments = attachments.isNotEmpty(),
                    ),
                    onSend = onSend,
                    fieldModifier = Modifier.focusRequester(composerFocus),
                )
            }
        }
    }
}

/** Content width (dp at font scale 1, after padding) below which the tools leave the field's row; 360dp phones stay on one row. */
private val ComposerOneRowWidth = 320.dp

/**
 * [tools] beside [input], or above it when the width is tight for the font size. One Layout places both arrangements so
 * the tools keep their saved state (AttachMenu's pending photo path) across a rotation that switches them.
 */
@Composable
internal fun ComposerBar(tools: @Composable RowScope.() -> Unit, input: @Composable RowScope.() -> Unit) {
    val rowArrangement = Arrangement.spacedBy(Spacing.s)
    Layout(
        content = {
            Row(horizontalArrangement = rowArrangement, verticalAlignment = Alignment.CenterVertically) { tools() }
            Row(horizontalArrangement = rowArrangement, verticalAlignment = Alignment.CenterVertically) { input() }
        },
        modifier = Modifier.fillMaxWidth().padding(Spacing.m).testTag("chat-composer"),
    ) { measurables, constraints ->
        val width = constraints.maxWidth
        val gap = Spacing.s.roundToPx()
        val tools = measurables[0].measure(constraints.copy(minWidth = 0, minHeight = 0))
        val oneRow = width >= (ComposerOneRowWidth * fontScale).roundToPx()
        val inputWidth = if (oneRow) (width - tools.width - gap).coerceAtLeast(0) else width
        val input = measurables[1].measure(Constraints(minWidth = inputWidth, maxWidth = inputWidth, maxHeight = constraints.maxHeight))
        val height = (if (oneRow) maxOf(tools.height, input.height) else tools.height + gap + input.height)
            .coerceIn(constraints.minHeight, constraints.maxHeight)
        layout(width, height) {
            if (oneRow) {
                tools.placeRelative(0, (height - tools.height) / 2)
                input.placeRelative(tools.width + gap, (height - input.height) / 2)
            } else {
                tools.placeRelative(0, 0)
                input.placeRelative(0, tools.height + gap)
            }
        }
    }
}

internal fun composerCanSend(sending: Boolean, agentRunWithFiles: Boolean, filesReady: Boolean, draft: String, hasAttachments: Boolean): Boolean =
    !sending && !agentRunWithFiles && filesReady && (draft.isNotBlank() || hasAttachments)

/**
 * The draft field and the Send icon button. Both the button and the keyboard's Send key go through one path gated on [canSend].
 * The Send key takes the soft keyboard's Enter, so a newline comes from a hardware Enter or a paste.
 */
@Composable
internal fun RowScope.ComposerInput(
    draft: TextFieldValue,
    onDraftChange: (TextFieldValue) -> Unit,
    placeholder: String,
    canSend: Boolean,
    onSend: () -> Unit,
    fieldModifier: Modifier = Modifier,
) {
    val send = { if (canSend) onSend() }
    OutlinedTextField(
        value = draft,
        onValueChange = onDraftChange,
        modifier = Modifier.weight(1f).then(fieldModifier).testTag("chat-composer-field"),
        placeholder = { Text(placeholder, maxLines = 1, overflow = TextOverflow.Ellipsis) },
        keyboardOptions = KeyboardOptions(imeAction = ImeAction.Send),
        keyboardActions = KeyboardActions(onSend = { send() }),
    )
    // An icon, so the button does not grow with the font size and squeeze the field.
    FilledIconButton(modifier = Modifier.testTag("chat-composer-send"), enabled = canSend, onClick = send) {
        Icon(painterResource(R.drawable.ic_send), contentDescription = stringResource(R.string.chat_send))
    }
}

private fun caretAtEnd(text: String) = TextFieldValue(text, TextRange(text.length))

private const val PREVIEW_SESSION = "s1"

private val PREVIEW_TURNS = listOf(
    Quest("q1", PREVIEW_SESSION, "What should I pack for a weekend ride?", "Water, a spare tube, a pump and a light jacket.", QuestStatus.DONE, null, null),
    Quest("q2", PREVIEW_SESSION, "And for the rain?", "Add a waterproof shell and mudguards.", QuestStatus.DONE, null, null),
)

@Composable
private fun ChatPreview(
    state: ChatState,
    attachments: List<ComposerAttachment> = emptyList(),
    draft: String = "",
    problem: String? = null,
    canStartAgentRun: Boolean = state.sessionId != null,
) {
    B4MTheme {
        ChatScreen(
            state = state,
            attachments = attachments,
            draft = caretAtEnd(draft),
            onDraftChange = {},
            newChat = state.sessionId == null,
            problem = problem,
            transcriptBusy = false,
            canStartAgentRun = canStartAgentRun,
            messageActions = rememberMessageActions(),
            onBack = {},
            onVoice = {},
            onCopyTranscript = {},
            onShareTranscript = {},
            onRetryTurn = {},
            onRespond = { _, _, _ -> },
            onRetrySend = {},
            onRemoveAttachment = {},
            onRetryAttachment = {},
            onToggleAgentRun = {},
            onSend = {},
            attachMenu = { TextButton(onClick = {}) { Text(stringResource(R.string.capture_attach)) } },
        )
    }
}

@Preview(name = "Conversation", showBackground = true)
@Preview(name = "Conversation, dark", showBackground = true, uiMode = Configuration.UI_MODE_NIGHT_YES)
@Composable
private fun ChatConversationPreview() {
    ChatPreview(ChatState(sessionId = PREVIEW_SESSION, turns = PREVIEW_TURNS), draft = "Thanks!")
}

@Preview(name = "New chat", showBackground = true)
@Preview(name = "New chat, dark", showBackground = true, uiMode = Configuration.UI_MODE_NIGHT_YES)
@Composable
private fun ChatNewPreview() {
    ChatPreview(ChatState(sessionId = null))
}

@Preview(name = "Loading", showBackground = true)
@Composable
private fun ChatLoadingPreview() {
    ChatPreview(ChatState(sessionId = PREVIEW_SESSION, loading = true))
}

@Preview(name = "Reply streaming", showBackground = true)
@Composable
private fun ChatStreamingPreview() {
    ChatPreview(
        ChatState(
            sessionId = PREVIEW_SESSION,
            turns = PREVIEW_TURNS.take(1) + Quest("q3", PREVIEW_SESSION, "Any route ideas?", "A loop along the", QuestStatus.RUNNING, null, null),
            sending = true,
            statusMessage = "Thinking\u2026",
        ),
    )
}

@Preview(name = "Send failed", showBackground = true)
@Preview(name = "Send failed, dark", showBackground = true, uiMode = Configuration.UI_MODE_NIGHT_YES)
@Composable
private fun ChatSendFailedPreview() {
    ChatPreview(
        ChatState(
            sessionId = PREVIEW_SESSION,
            turns = PREVIEW_TURNS.take(1),
            failedSends = listOf(FailedSend("f1", "And for the rain?", emptyList())),
            error = ChatError.Refused(errorCode = "insufficient_credits", message = null),
        ),
    )
}

@Preview(name = "Attachments", showBackground = true)
@Composable
private fun ChatAttachmentsPreview() {
    ChatPreview(
        ChatState(sessionId = PREVIEW_SESSION, turns = PREVIEW_TURNS.take(1)),
        attachments = listOf(
            ComposerAttachment("a1", "route.gpx", "application/gpx+xml", ComposerAttachment.Phase.Ready("file1")),
            ComposerAttachment("a2", "receipt.jpg", "image/jpeg", ComposerAttachment.Phase.Uploading),
            ComposerAttachment("a3", "notes.pdf", "application/pdf", ComposerAttachment.Phase.Failed(CaptureFailure.Offline)),
        ),
    )
}

@Preview(name = "Agent run with files", showBackground = true)
@Composable
private fun ChatAgentRunWithFilesPreview() {
    ChatPreview(
        ChatState(sessionId = PREVIEW_SESSION, turns = PREVIEW_TURNS.take(1), sendsAsAgentRun = true),
        attachments = listOf(ComposerAttachment("a1", "route.gpx", "application/gpx+xml", ComposerAttachment.Phase.Ready("file1"))),
        draft = "Plan three loops from this route",
    )
}
