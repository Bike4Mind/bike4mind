package com.bike4mind.app.ui

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.FilterChip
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
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.layout.Layout
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.text.TextRange
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.TextFieldValue
import androidx.compose.ui.unit.Constraints
import androidx.compose.ui.unit.dp
import androidx.lifecycle.ViewModel
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.viewModelScope
import androidx.lifecycle.viewmodel.compose.viewModel
import com.bike4mind.app.AppGraph
import com.bike4mind.app.R
import com.bike4mind.app.capture.PickedFile
import com.bike4mind.kit.capture.readyFileIds
import com.bike4mind.kit.chat.ChatError

class ChatViewModel(graph: AppGraph, sessionId: String?) : ViewModel() {
    val controller = graph.chat(sessionId, viewModelScope).also { it.start() }
    val attachments = graph.composerAttachments(viewModelScope)
    val dictation = graph.dictation(viewModelScope)

    override fun onCleared() {
        controller.stop()
        dictation.cancel()
        attachments.clear()
    }
}

/** [composeDraft] non-null (a launcher shortcut) fills the composer and focuses it; nothing is sent until send. */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun ChatScreen(graph: AppGraph, sessionId: String?, onBack: () -> Unit, composeDraft: String? = null) {
    // Scoped by AppRoot's ScreenScope: cleared (and the controller stopped) when this chat closes.
    val model = viewModel { ChatViewModel(graph, sessionId) }
    val state by model.controller.state.collectAsStateWithLifecycle()
    val attachments by model.attachments.state.collectAsStateWithLifecycle()
    val dictation by model.dictation.state.collectAsStateWithLifecycle()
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
    var offeredScan by remember { mutableStateOf<Pair<PickedFile, String>?>(null) }
    var handoff by remember { mutableStateOf<Pair<PickedFile, String>?>(null) }
    val list = rememberLazyListState()
    val fileIds = attachments.readyFileIds()
    val attachedMessage = stringResource(R.string.capture_attached_message, attachments.joinToString(", ") { it.name })

    val rows = state.turns.size + state.failedSends.size
    LaunchedEffect(rows) {
        if (rows > 0) list.animateScrollToItem(rows - 1)
    }

    DictationDialog(
        state = dictation,
        onDone = { model.dictation.finish { text -> draft = caretAtEnd(if (draft.text.isBlank()) text else "${draft.text} $text") } },
        onCancel = model.dictation::cancel,
        onDismissFailure = model.dictation::dismissFailure,
    )

    Scaffold(
        topBar = {
            TopAppBar(
                title = { TopBarTitle(stringResource(if (sessionId == null && state.sessionId == null) R.string.chat_title_new else R.string.chat_title)) },
                navigationIcon = { TopBarBackButton(onClick = onBack, modifier = Modifier.testTag("chat-back-btn")) },
            )
        },
    ) { padding ->
        Column(modifier = Modifier.fillMaxSize().padding(padding).imePadding()) {
            if (state.loading) LinearProgressIndicator(modifier = Modifier.fillMaxWidth())
            LazyColumn(
                state = list,
                modifier = Modifier.weight(1f).fillMaxWidth(),
                verticalArrangement = Arrangement.spacedBy(Spacing.m),
            ) {
                items(state.turns, key = { it.id }) { turn ->
                    Turn(turn, state, onRetry = { model.controller.retryTurn(turn.id) }) { action, decision -> model.controller.respond(turn.id, action, decision) }
                }
                items(state.failedSends, key = { it.id }) { failed ->
                    FailedSendRow(failed, retryEnabled = !state.sending) { model.controller.retry(failed.id) }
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
            AttachmentList(attachments, onRemove = model.attachments::remove, onRetry = model.attachments::retry)
            ComposerBar(tools = {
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
                // An agent run reports progress in its notification (push/AgentRunNotifications.kt), not here.
                if (model.controller.canStartAgentRun(state)) {
                    FilterChip(
                        selected = state.sendsAsAgentRun,
                        onClick = { model.controller.setSendsAsAgentRun(!state.sendsAsAgentRun) },
                        label = { Text(stringResource(R.string.chat_agent_toggle)) },
                        modifier = Modifier.testTag("chat-composer-agent-toggle"),
                    )
                }
            }) {
                ComposerInput(
                    draft = draft,
                    onDraftChange = { draft = it },
                    placeholder = stringResource(if (state.sendsAsAgentRun) R.string.chat_agent_placeholder else R.string.chat_message_placeholder),
                    canSend = composerCanSend(
                        sending = state.sending,
                        agentRunWithFiles = agentRunWithFiles,
                        filesReady = fileIds != null,
                        draft = draft.text,
                        hasAttachments = attachments.isNotEmpty(),
                    ),
                    onSend = {
                        // A turn needs words; files sent on their own go out named.
                        val message = draft.text.ifBlank { attachedMessage }
                        val sentFileIds = fileIds.orEmpty()
                        model.controller.send(message, sentFileIds) { model.attachments.clear(sentFileIds) }
                        draft = TextFieldValue()
                    },
                    fieldModifier = Modifier.focusRequester(composer),
                )
            }
        }
    }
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

/** Content width (dp at font scale 1) below which the composer's tools leave the field's row; scaled by the font scale. */
private val ComposerOneRowWidth = 360.dp

/**
 * The composer: [tools] (attach, agent toggle) beside [input], or on their own row above it when the width is tight
 * for the font size, which at large fonts otherwise squeezes the field to a sliver and wraps Send a letter per line.
 * One Layout places both arrangements so [tools] and [input] keep their composition position, and with it their
 * saved state (AttachMenu's pending photo path) across a rotation that switches the arrangement.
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
 * The draft field and Send button. Both the button and the keyboard's Send key go through one path gated on [canSend].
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
        placeholder = { Text(placeholder) },
        keyboardOptions = KeyboardOptions(imeAction = ImeAction.Send),
        keyboardActions = KeyboardActions(onSend = { send() }),
    )
    Button(modifier = Modifier.testTag("chat-composer-send"), enabled = canSend, onClick = send) {
        Text(stringResource(R.string.chat_send), maxLines = 1, softWrap = false)
    }
}

private fun caretAtEnd(text: String) = TextFieldValue(text, TextRange(text.length))
