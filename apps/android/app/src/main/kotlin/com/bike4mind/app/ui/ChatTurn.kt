package com.bike4mind.app.ui

import androidx.compose.animation.animateContentSize
import androidx.compose.animation.core.RepeatMode
import androidx.compose.animation.core.StartOffset
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.tween
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import com.bike4mind.app.R
import com.bike4mind.kit.approvals.PendingActionDecision
import com.bike4mind.kit.chat.ChatState
import com.bike4mind.kit.chat.FailedSend
import com.bike4mind.kit.sessions.PendingAction
import com.bike4mind.kit.sessions.Quest

@Composable
internal fun FailedSendRow(failed: FailedSend, retryEnabled: Boolean, onRetry: () -> Unit) {
    FailedRow(
        message = failed.message,
        reason = failed.reason?.let { stringResource(R.string.chat_send_failed_reason, it) } ?: stringResource(R.string.chat_send_failed),
        retryEnabled = retryEnabled,
        onRetry = onRetry,
        modifier = Modifier.padding(horizontal = Spacing.m).testTag("chat-failed-send"),
        retryTag = "chat-failed-send-retry-btn",
    )
}

/** A send or a turn that failed: the reason on an error-tinted surface, with a retry while [onRetry] is non-null. */
@Composable
private fun FailedRow(
    message: String?,
    reason: String,
    retryEnabled: Boolean,
    onRetry: (() -> Unit)?,
    modifier: Modifier,
    retryTag: String,
) {
    val dark = isSystemInDarkTheme()
    val destructive = BrandTokens.Colors.destructive.pick(dark)
    Surface(
        color = destructive.copy(alpha = 0.08f),
        border = BorderStroke(1.dp, destructive.copy(alpha = 0.3f)),
        shape = RoundedCornerShape(BrandTokens.Radius.lg),
        modifier = modifier.fillMaxWidth(),
    ) {
        Column(modifier = Modifier.padding(start = Spacing.m, end = Spacing.s, top = Spacing.s, bottom = Spacing.s)) {
            message?.let {
                Text(it, style = MaterialTheme.typography.bodyLarge, modifier = Modifier.padding(end = Spacing.s).testTag("message-failed"))
            }
            Row(verticalAlignment = Alignment.CenterVertically) {
                Text(reason, color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodyMedium, modifier = Modifier.weight(1f))
                onRetry?.let {
                    TextButton(onClick = it, enabled = retryEnabled, modifier = Modifier.testTag(retryTag)) {
                        Text(stringResource(R.string.action_try_again))
                    }
                }
            }
        }
    }
}

/** Three dots pulsing in turn while a reply has no text yet. */
@Composable
internal fun PendingReplyIndicator() {
    val label = stringResource(R.string.chat_reply_pending_label)
    val color = BrandTokens.Colors.textPrimary.pick(isSystemInDarkTheme())
    val transition = rememberInfiniteTransition(label = "pending-reply")
    Row(
        horizontalArrangement = Arrangement.spacedBy(Spacing.xs),
        modifier = Modifier
            .padding(vertical = Spacing.s)
            .testTag("message-pending")
            .semantics(mergeDescendants = true) { contentDescription = label },
    ) {
        repeat(3) { index ->
            val alpha by transition.animateFloat(
                initialValue = 0.25f,
                targetValue = 1f,
                animationSpec = infiniteRepeatable(
                    animation = tween(durationMillis = 600),
                    repeatMode = RepeatMode.Reverse,
                    initialStartOffset = StartOffset(index * 200),
                ),
                label = "pending-dot-$index",
            )
            Box(modifier = Modifier.size(8.dp).graphicsLayer { this.alpha = alpha }.background(color, CircleShape))
        }
    }
}

@Composable
internal fun Turn(
    turn: Quest,
    chat: ChatState,
    onRetry: () -> Unit = {},
    actions: MessageActions = rememberMessageActions(),
    onRespond: (PendingAction, PendingActionDecision) -> Unit,
) {
    Column(
        modifier = Modifier.fillMaxWidth().animateContentSize().padding(horizontal = Spacing.m),
        verticalArrangement = Arrangement.spacedBy(Spacing.s),
    ) {
        turn.prompt?.let { prompt ->
            PromptBubble(prompt, actions)
        }
        val reply = turn.reply
        when {
            turn.failed -> FailedRow(
                message = null,
                reason = turn.errorCode?.let { stringResource(R.string.chat_reply_failed_code, it) } ?: stringResource(R.string.chat_reply_failed),
                retryEnabled = !chat.sending,
                // Retry resends the prompt, so a failed turn without one has nothing to send.
                onRetry = onRetry.takeIf { !turn.prompt.isNullOrBlank() && chat.canRetryTurn(turn.id) },
                modifier = Modifier.testTag("chat-failed-turn"),
                retryTag = "chat-failed-turn-retry-btn",
            )
            // LEGACY is also an image turn still generating (status unset until it settles), so it keeps the indicator.
            reply.isNullOrEmpty() && !turn.status.isTerminal -> PendingReplyIndicator()
            reply != null -> {
                val shareable = turn.shareableReply
                var selecting by rememberSaveable(turn.id) { mutableStateOf(false) }
                LaunchedEffect(shareable) { if (shareable == null) selecting = false }
                // A SelectionContainer claims long-press on every text node, so it is a mode the menu opens,
                // not always on: the menu's own gesture steps aside while it is active.
                MessageActionsBox(shareable, actions, onSelectText = { selecting = true }, longPress = !selecting) {
                    if (selecting) {
                        SelectionContainer(Modifier.testTag("message-selection")) {
                            MarkdownReply(reply, Modifier.testTag("message-assistant"))
                        }
                    } else {
                        MarkdownReply(reply, Modifier.testTag("message-assistant"))
                    }
                }
                if (selecting) {
                    TextButton(onClick = { selecting = false }, modifier = Modifier.testTag("message-select-done")) {
                        Text(stringResource(R.string.message_select_done))
                    }
                }
            }
        }
        turn.pendingAction?.let { action ->
            ApprovalCard(action, chat.approval(turn.id, action)) { decision -> onRespond(action, decision) }
        }
    }
}

/** The user's prompt as typed, right-aligned in a tinted bubble; never parsed as Markdown, matching iOS. */
@Composable
private fun PromptBubble(prompt: String, actions: MessageActions) {
    val dark = isSystemInDarkTheme()
    val colors = BrandTokens.Colors
    BoxWithConstraints(modifier = Modifier.fillMaxWidth(), contentAlignment = Alignment.CenterEnd) {
        MessageActionsBox(prompt.takeIf { it.isNotBlank() }, actions) {
            Surface(
                color = colors.promptBubble.pick(dark),
                border = BorderStroke(1.dp, colors.borderSoft.pick(dark)),
                shape = RoundedCornerShape(BrandTokens.Radius.xl),
                modifier = Modifier.widthIn(max = maxWidth * 0.85f).testTag("message-user"),
            ) {
                Text(
                    prompt,
                    style = MaterialTheme.typography.bodyLarge,
                    color = colors.textPrimary.pick(dark),
                    modifier = Modifier.padding(horizontal = Spacing.m, vertical = Spacing.s),
                )
            }
        }
    }
}
