package com.bike4mind.app.ui

import androidx.annotation.StringRes
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedCard
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import com.bike4mind.app.R
import com.bike4mind.kit.approvals.ApprovalCardState
import com.bike4mind.kit.approvals.PendingActionDecision
import com.bike4mind.kit.approvals.PendingActionFailure
import com.bike4mind.kit.sessions.PendingAction
import kotlinx.coroutines.delay

/**
 * Shows which tool the agent is waiting on and with what, and answers it. The server decides whether the request
 * is still current, so a late, replaced or already-answered request comes back as a message here, never as a
 * silent no-op. Twin of the PendingActionCard in apps/ios MessageBubble.swift.
 */
@Composable
fun ApprovalCard(action: PendingAction, state: ApprovalCardState, onRespond: (PendingActionDecision) -> Unit) {
    // Re-read the clock every 30 s so an unanswered card turns into "expired" without a new frame.
    val now by produceState(System.currentTimeMillis()) {
        while (true) {
            delay(LAPSE_CHECK_MS)
            value = System.currentTimeMillis()
        }
    }
    val lapsed = action.hasLapsed(now)
    // Approve waits until every argument has been shown in full, so nothing clipped is approved unseen.
    var expanded by remember(action) { mutableStateOf(false) }
    var clipped by remember(action) { mutableStateOf(false) }

    OutlinedCard(modifier = Modifier.fillMaxWidth().testTag("message-pending-action")) {
        Column(modifier = Modifier.padding(Spacing.m), verticalArrangement = Arrangement.spacedBy(Spacing.s)) {
            Text(action.tool, style = MaterialTheme.typography.labelLarge, fontWeight = FontWeight.SemiBold)
            action.connector?.let { connector ->
                Text(
                    stringResource(R.string.approval_connector, connector.displayName, connector.urlHost),
                    style = MaterialTheme.typography.bodySmall,
                    modifier = Modifier.testTag("message-approval-connector"),
                )
            }
            action.params.toSortedMap().forEach { (name, value) ->
                Text(
                    stringResource(R.string.approval_param, name, value),
                    style = MaterialTheme.typography.bodySmall,
                    fontFamily = FontFamily.Monospace,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                    maxLines = if (expanded) Int.MAX_VALUE else COLLAPSED_PARAM_LINES,
                    overflow = TextOverflow.Ellipsis,
                    onTextLayout = { if (it.hasVisualOverflow) clipped = true },
                )
            }
            if (clipped) {
                TextButton(onClick = { expanded = !expanded }, modifier = Modifier.testTag("message-approval-expand-btn")) {
                    Text(stringResource(if (expanded) R.string.approval_show_less else R.string.approval_show_all))
                }
            }
            Row(horizontalArrangement = Arrangement.spacedBy(Spacing.s), verticalAlignment = Alignment.CenterVertically) {
                Text(
                    status(state, lapsed),
                    style = MaterialTheme.typography.labelMedium,
                    color = if (state is ApprovalCardState.Failed) MaterialTheme.colorScheme.error else MaterialTheme.colorScheme.onSurfaceVariant,
                    modifier = Modifier.weight(1f, fill = false).testTag("message-approval-status"),
                )
                if (state is ApprovalCardState.Submitting) CircularProgressIndicator(modifier = Modifier.size(Spacing.m))
            }
            if (state.offersDecision && !lapsed) {
                Row(horizontalArrangement = Arrangement.spacedBy(Spacing.s)) {
                    Button(
                        onClick = { onRespond(PendingActionDecision.APPROVE) },
                        enabled = !clipped || expanded,
                        modifier = Modifier.testTag("message-approve-btn"),
                    ) {
                        Text(stringResource(R.string.approval_approve))
                    }
                    OutlinedButton(
                        onClick = { onRespond(PendingActionDecision.DENY) },
                        colors = ButtonDefaults.outlinedButtonColors(contentColor = MaterialTheme.colorScheme.error),
                        modifier = Modifier.testTag("message-deny-btn"),
                    ) {
                        Text(stringResource(R.string.approval_deny))
                    }
                }
            }
        }
    }
}

@Composable
private fun status(state: ApprovalCardState, lapsed: Boolean): String = when (state) {
    ApprovalCardState.Open -> stringResource(if (lapsed) R.string.approval_lapsed else R.string.approval_open)
    is ApprovalCardState.Submitting -> stringResource(
        if (state.decision == PendingActionDecision.APPROVE) R.string.approval_approving else R.string.approval_denying,
    )
    is ApprovalCardState.Answered -> when {
        state.result.decision == PendingActionDecision.DENY -> stringResource(R.string.approval_denied)
        state.result.toolSucceeded -> stringResource(R.string.approval_approved)
        else -> stringResource(R.string.approval_approved_tool_failed)
    }
    is ApprovalCardState.Failed -> failure(state.failure)
}

@Composable
private fun failure(failure: PendingActionFailure): String =
    (failure as? PendingActionFailure.Refused)?.reason ?: stringResource(failure.messageRes())

/** Shared with the notification buttons (push/NotificationActionReceiver), so both say the same. */
@StringRes
internal fun PendingActionFailure.messageRes(): Int = when (this) {
    PendingActionFailure.Replaced -> R.string.approval_failed_replaced
    PendingActionFailure.Expired -> R.string.approval_failed_expired
    PendingActionFailure.AlreadyResolved -> R.string.approval_failed_already_answered
    PendingActionFailure.NotFound -> R.string.approval_failed_not_found
    PendingActionFailure.Unavailable, is PendingActionFailure.Refused -> R.string.approval_failed_unavailable
    PendingActionFailure.Offline -> R.string.approval_failed_offline
    PendingActionFailure.RateLimited -> R.string.approval_failed_rate_limited
    PendingActionFailure.ServerError -> R.string.approval_failed_server
    PendingActionFailure.SignedOut -> R.string.approval_failed_signed_out
    PendingActionFailure.UpgradeRequired -> R.string.approval_failed_upgrade
}

private const val LAPSE_CHECK_MS = 30_000L
private const val COLLAPSED_PARAM_LINES = 2
