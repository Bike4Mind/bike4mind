package com.bike4mind.app.ui

import android.content.res.Configuration
import android.net.Uri
import androidx.browser.customtabs.CustomTabsIntent
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.material3.Button
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.tooling.preview.Preview
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.bike4mind.app.AppGraph
import com.bike4mind.app.B4MApplication
import com.bike4mind.app.R
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.launch

/** The debug-only server switch: [url] is what the person typed, [current] the server in use. */
data class SignInServerPicker(val url: String, val current: String, val problem: String? = null) {
    val canApply: Boolean get() = url.trim().trimEnd('/') != current
}

/** Sign-in runs the server's own web flow (email, Google, ...) in a Custom Tab; the redirect returns to MainActivity. */
@Composable
fun SignInRoute(app: B4MApplication, graph: AppGraph, signInError: MutableStateFlow<String?>, modifier: Modifier = Modifier) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val error by signInError.collectAsStateWithLifecycle()
    val current = graph.environment.baseUrl
    var url by remember(current) { mutableStateOf(current) }
    var problem by remember { mutableStateOf<String?>(null) }

    SignInScreen(
        error = error,
        onSignIn = {
            signInError.value = null
            CustomTabsIntent.Builder().build().launchUrl(context, Uri.parse(graph.beginSignIn()))
        },
        // Release builds always use production, so they get no picker.
        server = if (app.environments.canSwitch) SignInServerPicker(url, current, problem) else null,
        onServerUrlChange = { url = it },
        onApplyServer = {
            scope.launch {
                problem = try {
                    app.switchServer(url)
                    null
                } catch (invalid: IllegalArgumentException) {
                    invalid.message
                }
            }
        },
        modifier = modifier,
    )
}

@Composable
fun SignInScreen(
    error: String?,
    onSignIn: () -> Unit,
    server: SignInServerPicker?,
    onServerUrlChange: (String) -> Unit,
    onApplyServer: () -> Unit,
    modifier: Modifier = Modifier,
) {
    Column(
        modifier = modifier.fillMaxSize().safeDrawingPadding().padding(Spacing.l),
        verticalArrangement = Arrangement.spacedBy(Spacing.m, Alignment.CenterVertically),
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        Text(stringResource(R.string.signin_title), style = MaterialTheme.typography.headlineLarge)
        Button(modifier = Modifier.testTag("signin-submit-btn"), onClick = onSignIn) {
            Text(stringResource(R.string.signin_action))
        }
        error?.let { Text(it, color = MaterialTheme.colorScheme.error, modifier = Modifier.testTag("signin-error-text")) }
        server?.let { ServerPicker(server = it, onUrlChange = onServerUrlChange, onApply = onApplyServer) }
    }
}

@Composable
private fun ServerPicker(server: SignInServerPicker, onUrlChange: (String) -> Unit, onApply: () -> Unit, modifier: Modifier = Modifier) {
    Column(modifier = modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(Spacing.s)) {
        Text(stringResource(R.string.signin_server_label), style = MaterialTheme.typography.labelLarge)
        OutlinedTextField(
            value = server.url,
            onValueChange = onUrlChange,
            singleLine = true,
            modifier = Modifier.fillMaxWidth().testTag("debug-server-url-input"),
        )
        OutlinedButton(modifier = Modifier.testTag("debug-server-apply-btn"), enabled = server.canApply, onClick = onApply) {
            Text(stringResource(R.string.signin_server_apply))
        }
        server.problem?.let { Text(it, color = MaterialTheme.colorScheme.error) }
    }
}

private const val PREVIEW_SERVER = "http://10.0.2.2:3000"

@Composable
private fun SignInPreview(error: String? = null, server: SignInServerPicker? = null) {
    B4MTheme {
        Surface {
            SignInScreen(error = error, onSignIn = {}, server = server, onServerUrlChange = {}, onApplyServer = {})
        }
    }
}

@Preview(name = "Release", showBackground = true)
@Preview(name = "Release, dark", showBackground = true, uiMode = Configuration.UI_MODE_NIGHT_YES)
@Composable
private fun SignInReleasePreview() {
    SignInPreview()
}

@Preview(name = "Sign-in failed", showBackground = true)
@Preview(name = "Sign-in failed, dark", showBackground = true, uiMode = Configuration.UI_MODE_NIGHT_YES)
@Composable
private fun SignInFailedPreview() {
    SignInPreview(error = stringResource(R.string.signin_failed))
}

@Preview(name = "Debug server picker", showBackground = true)
@Preview(name = "Debug server picker, dark", showBackground = true, uiMode = Configuration.UI_MODE_NIGHT_YES)
@Composable
private fun SignInServerPickerPreview() {
    SignInPreview(server = SignInServerPicker(url = PREVIEW_SERVER, current = PREVIEW_SERVER))
}

@Preview(name = "Debug server edited", showBackground = true)
@Composable
private fun SignInServerEditedPreview() {
    SignInPreview(server = SignInServerPicker(url = "http://10.0.2.2:4000", current = PREVIEW_SERVER))
}

@Preview(name = "Debug server rejected", showBackground = true)
@Preview(name = "Debug server rejected, dark", showBackground = true, uiMode = Configuration.UI_MODE_NIGHT_YES)
@Composable
private fun SignInServerRejectedPreview() {
    SignInPreview(
        server = SignInServerPicker(url = "not a url", current = PREVIEW_SERVER, problem = "Not an http(s) URL: not a url"),
    )
}
