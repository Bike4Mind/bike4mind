package com.bike4mind.app.ui

import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.bike4mind.app.AppGraph
import kotlinx.coroutines.launch

/** Shared actual Retry binding, so tests exercise the same graph operation used by AppRoot. */
@Composable
internal fun SignOutFailureNotice(graph: AppGraph) {
    val message by graph.signOutError.collectAsStateWithLifecycle()
    val scope = rememberCoroutineScope()
    message?.let { SessionRecoveryNotice(it) { scope.launch { graph.signOut() } } }
}

@Composable
internal fun SessionRecoveryNotice(message: String, onRetry: () -> Unit) {
    Column(Modifier.fillMaxWidth().testTag("session-recovery-notice")) {
        Text(message)
        TextButton(onClick = onRetry, modifier = Modifier.testTag("session-recovery-retry")) { Text("Retry") }
    }
}
