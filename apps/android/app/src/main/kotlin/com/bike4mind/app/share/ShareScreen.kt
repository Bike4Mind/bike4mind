package com.bike4mind.app.share

import android.content.res.Configuration
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.selection.selectable
import androidx.compose.material3.Button
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.RadioButton
import androidx.compose.material3.Scaffold
import androidx.compose.material3.SnackbarHost
import androidx.compose.material3.SnackbarHostState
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
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.tooling.preview.Preview
import androidx.lifecycle.ViewModel
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.viewModelScope
import androidx.lifecycle.viewmodel.compose.viewModel
import com.bike4mind.app.B4MApplication
import com.bike4mind.app.R
import com.bike4mind.app.ui.B4MTheme
import com.bike4mind.app.ui.Spacing
import com.bike4mind.app.ui.TopBarIconButton
import com.bike4mind.app.ui.TopBarTitle
import com.bike4mind.kit.capture.CaptureDestination
import com.bike4mind.kit.capture.IncomingFile
import com.bike4mind.kit.sessions.SessionSummary
import java.io.ByteArrayInputStream
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull

private const val NEW_CHAT = ""

/** How long the sent acknowledgement stays up before the sheet closes, in ms. */
private const val SENT_ACK_MS = 1_500L

internal enum class SendState { Idle, Sending, Failed, Queued }

/** Owns the send so a rotation mid-enqueue neither drops the worker scheduling nor re-enables the form. */
internal class ShareSendViewModel(private val io: CoroutineDispatcher = Dispatchers.IO) : ViewModel() {
    var state by mutableStateOf(SendState.Idle)
        private set

    /** Runs [enqueue] off the main thread; [onQueued] must not capture the Activity, since this outlives it. */
    fun send(enqueue: suspend () -> Unit, onQueued: () -> Unit) {
        if (state == SendState.Sending || state == SendState.Queued) return
        state = SendState.Sending
        viewModelScope.launch {
            state = try {
                withContext(io) { enqueue() }
                onQueued()
                SendState.Queued
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (error: Exception) {
                SendState.Failed
            }
        }
    }
}

/**
 * Choose New chat or a recent chat, add a message, send. Sending only queues; CaptureWorker delivers. [onQueued] runs
 * as soon as the job is queued, then a Snackbar acknowledges it briefly before [onDone] closes the sheet.
 *
 * Owns the session restore, the recent chats load, the choice, the note and the send; [ShareScreen] draws them.
 */
@Composable
fun ShareRoute(
    app: B4MApplication,
    content: SharedContent,
    onQueued: () -> Unit,
    onDone: () -> Unit,
    onOpenApp: () -> Unit,
    onCancel: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val graph = app.graph.collectAsStateWithLifecycle().value ?: return
    val signedIn by graph.session.isSignedIn.collectAsStateWithLifecycle()
    var restored by remember(graph) { mutableStateOf(false) }
    var chats by remember { mutableStateOf<List<SessionSummary>?>(null) }
    var chatsFailed by remember { mutableStateOf(false) }
    var chosen by rememberSaveable { mutableStateOf(NEW_CHAT) }
    var note by rememberSaveable { mutableStateOf("") }
    val sender = viewModel { ShareSendViewModel() }
    val queued = sender.state == SendState.Queued
    val snackbar = remember { SnackbarHostState() }
    val sentMessage = stringResource(R.string.share_sending)
    val attached = stringResource(R.string.capture_attached_message, content.files.joinToString(", ") { it.name })

    LaunchedEffect(queued) {
        if (!queued) return@LaunchedEffect
        withTimeoutOrNull(SENT_ACK_MS) { snackbar.showSnackbar(sentMessage) }
        onDone()
    }
    LaunchedEffect(graph) {
        graph.session.restore()
        restored = true
    }
    LaunchedEffect(graph, signedIn) {
        if (!signedIn) return@LaunchedEffect
        try {
            chats = graph.sessions.list().sessions
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (error: Exception) {
            chatsFailed = true
        }
    }

    ShareScreen(
        content = content,
        restored = restored,
        signedIn = signedIn,
        chats = chats,
        chatsFailed = chatsFailed,
        chosen = chosen,
        note = note,
        sendState = sender.state,
        onChoose = { chosen = it },
        onNoteChange = { note = it },
        onSend = {
            val destination = if (chosen == NEW_CHAT) {
                CaptureDestination.NewChat
            } else {
                CaptureDestination.Session(chosen, chats?.firstOrNull { it.id == chosen }?.title)
            }
            val message = listOf(note.trim(), content.text.orEmpty()).filter { it.isNotEmpty() }
                .joinToString("\n\n").ifEmpty { attached }
            sender.send({ graph.capture.enqueue(destination, message, content.files) }, onQueued)
        },
        onOpenApp = onOpenApp,
        onCancel = onCancel,
        modifier = modifier,
        snackbarHostState = snackbar,
    )
}

/**
 * The share sheet's form: what was shared, a note, and New chat or a recent chat to send it to. Stateless:
 * [ShareRoute] supplies the state and handles every callback. [chosen] is a chat id, or [NEW_CHAT]; [chats] is
 * null while the recent chats load.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun ShareScreen(
    content: SharedContent,
    restored: Boolean,
    signedIn: Boolean,
    chats: List<SessionSummary>?,
    chatsFailed: Boolean,
    chosen: String,
    note: String,
    sendState: SendState,
    onChoose: (String) -> Unit,
    onNoteChange: (String) -> Unit,
    onSend: () -> Unit,
    onOpenApp: () -> Unit,
    onCancel: () -> Unit,
    modifier: Modifier = Modifier,
    snackbarHostState: SnackbarHostState = remember { SnackbarHostState() },
) {
    Scaffold(
        modifier = modifier,
        snackbarHost = { SnackbarHost(snackbarHostState, Modifier.testTag("share-sent-snackbar")) },
        topBar = {
            TopAppBar(
                title = { TopBarTitle(stringResource(R.string.share_title)) },
                navigationIcon = {
                    TopBarIconButton(
                        icon = R.drawable.ic_close,
                        label = stringResource(R.string.share_cancel),
                        onClick = onCancel,
                        modifier = Modifier.testTag("share-cancel-btn"),
                    )
                },
                actions = {
                    TextButton(
                        modifier = Modifier.testTag("share-send-btn"),
                        enabled = signedIn && sendState != SendState.Sending && sendState != SendState.Queued && !content.isEmpty,
                        onClick = onSend,
                    ) { Text(stringResource(R.string.share_send)) }
                },
            )
        },
    ) { padding ->
        Column(
            modifier = Modifier.fillMaxSize().padding(padding).imePadding().padding(horizontal = Spacing.m),
            verticalArrangement = Arrangement.spacedBy(Spacing.m),
        ) {
            when {
                !restored -> LinearProgressIndicator(modifier = Modifier.fillMaxWidth())
                !signedIn -> {
                    Text(stringResource(R.string.share_signed_out))
                    Button(onClick = onOpenApp) { Text(stringResource(R.string.share_open_app)) }
                }
                content.isEmpty -> Text(stringResource(R.string.share_nothing))
                else -> {
                    content.text?.let { Text(it, maxLines = 4, style = MaterialTheme.typography.bodyMedium) }
                    if (content.files.isNotEmpty()) {
                        Text(
                            pluralStringResource(R.plurals.share_files, content.files.size, content.files.size) + ": " +
                                content.files.joinToString(", ") { it.name },
                            style = MaterialTheme.typography.bodyMedium,
                            maxLines = 3,
                        )
                    }
                    if (sendState == SendState.Failed) Text(stringResource(R.string.share_read_failed), color = MaterialTheme.colorScheme.error)
                    OutlinedTextField(
                        value = note,
                        onValueChange = onNoteChange,
                        label = { Text(stringResource(R.string.share_note_label)) },
                        modifier = Modifier.fillMaxWidth().testTag("share-note-field"),
                    )
                    Text(stringResource(R.string.share_destination), style = MaterialTheme.typography.titleSmall)
                    if (chatsFailed) Text(stringResource(R.string.share_chats_failed), color = MaterialTheme.colorScheme.error)
                    if (chats == null && !chatsFailed) LinearProgressIndicator(modifier = Modifier.fillMaxWidth())
                    LazyColumn(modifier = Modifier.weight(1f).fillMaxWidth()) {
                        item(key = NEW_CHAT) {
                            DestinationRow(stringResource(R.string.share_new_chat), chosen == NEW_CHAT, "share-destination-new") { onChoose(NEW_CHAT) }
                        }
                        items(chats.orEmpty(), key = { it.id }) { chat ->
                            DestinationRow(chat.title, chosen == chat.id, "share-destination-chat") { onChoose(chat.id) }
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun DestinationRow(label: String, selected: Boolean, tag: String, onSelect: () -> Unit) {
    Row(
        modifier = Modifier.fillMaxWidth().selectable(selected = selected, onClick = onSelect, role = Role.RadioButton)
            .padding(vertical = Spacing.xs).testTag(tag),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(Spacing.s),
    ) {
        RadioButton(selected = selected, onClick = null)
        Text(label, maxLines = 1)
    }
}

private val PREVIEW_CHATS = listOf(
    SessionSummary("s1", "Trip planning", null, "2026-12-01T09:00:00Z"),
    SessionSummary("s2", "Quarterly numbers", null, "2026-11-28T16:30:00Z"),
)

private val PREVIEW_CONTENT = SharedContent(
    text = "https://example.com/article",
    files = listOf(IncomingFile("receipt.pdf", "application/pdf") { ByteArrayInputStream(ByteArray(0)) }),
)

@Composable
private fun SharePreview(
    content: SharedContent = PREVIEW_CONTENT,
    restored: Boolean = true,
    signedIn: Boolean = true,
    chats: List<SessionSummary>? = PREVIEW_CHATS,
    chatsFailed: Boolean = false,
    chosen: String = NEW_CHAT,
    note: String = "",
    sendState: SendState = SendState.Idle,
) {
    B4MTheme {
        ShareScreen(
            content = content,
            restored = restored,
            signedIn = signedIn,
            chats = chats,
            chatsFailed = chatsFailed,
            chosen = chosen,
            note = note,
            sendState = sendState,
            onChoose = {},
            onNoteChange = {},
            onSend = {},
            onOpenApp = {},
            onCancel = {},
        )
    }
}

@Preview(name = "Ready", showBackground = true)
@Preview(name = "Ready, dark", showBackground = true, uiMode = Configuration.UI_MODE_NIGHT_YES)
@Composable
private fun ShareReadyPreview() {
    SharePreview(chosen = "s1", note = "For the trip")
}

@Preview(name = "Restoring", showBackground = true)
@Composable
private fun ShareRestoringPreview() {
    SharePreview(restored = false)
}

@Preview(name = "Signed out", showBackground = true)
@Composable
private fun ShareSignedOutPreview() {
    SharePreview(signedIn = false)
}

@Preview(name = "Nothing shared", showBackground = true)
@Composable
private fun ShareNothingPreview() {
    SharePreview(content = SharedContent(text = null, files = emptyList()))
}

@Preview(name = "Loading chats", showBackground = true)
@Composable
private fun ShareLoadingChatsPreview() {
    SharePreview(chats = null)
}

@Preview(name = "Chats failed", showBackground = true)
@Composable
private fun ShareChatsFailedPreview() {
    SharePreview(chats = null, chatsFailed = true)
}

@Preview(name = "Send failed", showBackground = true)
@Preview(name = "Send failed, dark", showBackground = true, uiMode = Configuration.UI_MODE_NIGHT_YES)
@Composable
private fun ShareSendFailedPreview() {
    SharePreview(sendState = SendState.Failed)
}

@Preview(name = "Sending", showBackground = true)
@Composable
private fun ShareSendingPreview() {
    SharePreview(sendState = SendState.Sending)
}
