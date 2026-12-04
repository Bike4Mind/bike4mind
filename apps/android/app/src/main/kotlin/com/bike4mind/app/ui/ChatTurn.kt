package com.bike4mind.app.ui

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.Card
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import com.bike4mind.app.R
import com.bike4mind.kit.approvals.PendingActionDecision
import com.bike4mind.kit.chat.ChatState
import com.bike4mind.kit.chat.FailedSend
import com.bike4mind.kit.sessions.PendingAction
import com.bike4mind.kit.sessions.Quest

@Composable
internal fun FailedSendRow(failed: FailedSend, retryEnabled: Boolean, onRetry: () -> Unit) {
    Column(modifier = Modifier.fillMaxWidth().padding(horizontal = Spacing.m).testTag("chat-failed-send")) {
        Card(modifier = Modifier.testTag("message-failed")) { Text(failed.message, modifier = Modifier.padding(Spacing.m)) }
        Row(verticalAlignment = Alignment.CenterVertically) {
            Text(failed.reason?.let { stringResource(R.string.chat_send_failed_reason, it) } ?: stringResource(R.string.chat_send_failed), color = MaterialTheme.colorScheme.error, modifier = Modifier.weight(1f))
            TextButton(onClick = onRetry, enabled = retryEnabled, modifier = Modifier.testTag("chat-failed-send-retry-btn")) {
                Text(stringResource(R.string.action_try_again))
            }
        }
    }
}

@Composable
internal fun Turn(turn: Quest, chat: ChatState, onRespond: (PendingAction, PendingActionDecision) -> Unit) {
    Column(modifier = Modifier.fillMaxWidth().padding(horizontal = Spacing.m), verticalArrangement = Arrangement.spacedBy(Spacing.s)) {
        turn.prompt?.let { prompt ->
            Card(modifier = Modifier.testTag("message-user")) { Text(prompt, modifier = Modifier.padding(Spacing.m)) }
        }
        val reply = turn.reply
        when {
            turn.failed -> Text(turn.errorCode?.let { stringResource(R.string.chat_reply_failed_code, it) } ?: stringResource(R.string.chat_reply_failed), color = MaterialTheme.colorScheme.error)
            reply.isNullOrEmpty() && !turn.status.isTerminal -> Text(stringResource(R.string.chat_reply_pending), style = MaterialTheme.typography.bodyLarge)
            reply != null -> MarkdownReply(reply, Modifier.testTag("message-assistant"))
        }
        turn.pendingAction?.let { action ->
            ApprovalCard(action, chat.approval(turn.id, action)) { decision -> onRespond(action, decision) }
        }
    }
}
