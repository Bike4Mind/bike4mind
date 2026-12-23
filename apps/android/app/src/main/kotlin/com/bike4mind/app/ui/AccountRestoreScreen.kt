package com.bike4mind.app.ui

import android.content.res.Configuration
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.material3.Button
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.tooling.preview.Preview
import androidx.lifecycle.ViewModel
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.viewModelScope
import androidx.lifecycle.viewmodel.compose.viewModel
import com.bike4mind.app.AppGraph
import com.bike4mind.app.R
import com.bike4mind.kit.account.AccountCallError
import com.bike4mind.kit.account.AccountDeletionController
import com.bike4mind.kit.account.AccountRestoreState
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.time.format.FormatStyle
import kotlinx.coroutines.launch

class AccountRestoreViewModel(graph: AppGraph) : ViewModel() {
    val controller = graph.accountRestore(viewModelScope)
}

/**
 * Covers the app while the account waits to be deleted (any call answered 403 `ACCOUNT_DELETION_PENDING`).
 * Restoring clears the signal and AppRoot returns to the chats list. Twin of apps/ios AccountRestoreView.
 *
 * Owns the view model and the sign-out; [AccountRestoreScreen] draws the screen.
 */
@Composable
fun AccountRestoreRoute(graph: AppGraph, scheduledFor: Instant?, modifier: Modifier = Modifier) {
    val model = viewModel { AccountRestoreViewModel(graph) }
    val state by model.controller.state.collectAsStateWithLifecycle()
    val scope = rememberCoroutineScope()

    AccountRestoreScreen(
        state = state,
        scheduledFor = scheduledFor,
        onRestore = model.controller::restore,
        onSignOut = { scope.launch { graph.signOut() } },
        modifier = modifier,
    )
}

/**
 * When the account will be deleted, with Restore and Sign out. Stateless: [AccountRestoreRoute] supplies the state
 * and handles both actions. A null [scheduledFor] falls back to the grace period in days.
 */
@Composable
fun AccountRestoreScreen(
    state: AccountRestoreState,
    scheduledFor: Instant?,
    onRestore: () -> Unit,
    onSignOut: () -> Unit,
    modifier: Modifier = Modifier,
) {
    Scaffold(modifier = modifier) { padding ->
        Column(
            modifier = Modifier.fillMaxSize().padding(padding).padding(Spacing.l).testTag("restore-screen"),
            verticalArrangement = Arrangement.spacedBy(Spacing.m, Alignment.CenterVertically),
        ) {
            Text(stringResource(R.string.restore_title), style = MaterialTheme.typography.headlineSmall)
            Text(
                if (scheduledFor != null) {
                    val date = DateTimeFormatter.ofLocalizedDate(FormatStyle.LONG).format(scheduledFor.atZone(ZoneId.systemDefault()))
                    stringResource(R.string.restore_scheduled_on, date)
                } else {
                    stringResource(R.string.restore_scheduled, AccountDeletionController.GRACE_PERIOD_DAYS)
                },
            )
            Text(stringResource(R.string.restore_body), color = MaterialTheme.colorScheme.onSurfaceVariant)
            state.error?.let { Text(accountErrorText(it), color = MaterialTheme.colorScheme.error) }
            Button(
                onClick = onRestore,
                enabled = !state.restoring,
                modifier = Modifier.fillMaxWidth().testTag("restore-account-btn"),
            ) {
                if (state.restoring) {
                    CircularProgressIndicator(modifier = Modifier.size(Spacing.m), color = MaterialTheme.colorScheme.onPrimary)
                } else {
                    Text(stringResource(R.string.restore_action))
                }
            }
            OutlinedButton(
                onClick = onSignOut,
                enabled = !state.restoring,
                modifier = Modifier.fillMaxWidth().testTag("restore-signout-btn"),
            ) { Text(stringResource(R.string.settings_sign_out)) }
        }
    }
}

// A fixed date so the previews read the same on every run.
private val PREVIEW_SCHEDULED_FOR: Instant = Instant.parse("2027-01-17T12:00:00Z")

@Composable
private fun AccountRestorePreview(state: AccountRestoreState, scheduledFor: Instant? = PREVIEW_SCHEDULED_FOR) {
    B4MTheme { AccountRestoreScreen(state = state, scheduledFor = scheduledFor, onRestore = {}, onSignOut = {}) }
}

@Preview(name = "Scheduled", showBackground = true)
@Preview(name = "Scheduled, dark", showBackground = true, uiMode = Configuration.UI_MODE_NIGHT_YES)
@Composable
private fun AccountRestoreScheduledPreview() {
    AccountRestorePreview(AccountRestoreState())
}

@Preview(name = "No date", showBackground = true)
@Composable
private fun AccountRestoreNoDatePreview() {
    AccountRestorePreview(AccountRestoreState(), scheduledFor = null)
}

@Preview(name = "Restoring", showBackground = true)
@Composable
private fun AccountRestoreRestoringPreview() {
    AccountRestorePreview(AccountRestoreState(restoring = true))
}

@Preview(name = "Restore failed", showBackground = true)
@Preview(name = "Restore failed, dark", showBackground = true, uiMode = Configuration.UI_MODE_NIGHT_YES)
@Composable
private fun AccountRestoreFailedPreview() {
    AccountRestorePreview(AccountRestoreState(error = AccountCallError.OFFLINE))
}
