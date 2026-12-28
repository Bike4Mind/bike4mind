package com.bike4mind.app.ui

import android.content.res.Configuration
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.material3.Button
import androidx.compose.material3.MaterialTheme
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
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.tooling.preview.Preview
import com.bike4mind.app.R
import kotlinx.coroutines.launch

/** Shown while the server answers 426 (upgrade required) to this build. Owns the in-flight recheck. */
@Composable
fun UpgradeRoute(minimumVersion: String?, recheck: suspend () -> Unit, modifier: Modifier = Modifier) {
    val scope = rememberCoroutineScope()
    var checking by remember { mutableStateOf(false) }

    UpgradeScreen(
        minimumVersion = minimumVersion,
        checking = checking,
        onTryAgain = {
            scope.launch {
                checking = true
                try {
                    recheck()
                } finally {
                    checking = false
                }
            }
        },
        modifier = modifier,
    )
}

@Composable
fun UpgradeScreen(minimumVersion: String?, checking: Boolean, onTryAgain: () -> Unit, modifier: Modifier = Modifier) {
    Column(
        modifier = modifier.fillMaxSize().safeDrawingPadding().padding(Spacing.l),
        verticalArrangement = Arrangement.spacedBy(Spacing.m, Alignment.CenterVertically),
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        Text(stringResource(R.string.upgrade_title), style = MaterialTheme.typography.headlineSmall)
        Text(
            text = minimumVersion?.let { stringResource(R.string.upgrade_body_version, it) }
                ?: stringResource(R.string.upgrade_body),
            textAlign = TextAlign.Center,
        )
        Button(enabled = !checking, onClick = onTryAgain) {
            Text(stringResource(R.string.action_try_again))
        }
    }
}

@Preview(name = "Minimum version known", showBackground = true)
@Preview(name = "Minimum version known, dark", showBackground = true, uiMode = Configuration.UI_MODE_NIGHT_YES)
@Composable
private fun UpgradeVersionPreview() {
    UpgradePreview(minimumVersion = "1.4.0")
}

@Preview(name = "No minimum version", showBackground = true)
@Preview(name = "No minimum version, dark", showBackground = true, uiMode = Configuration.UI_MODE_NIGHT_YES)
@Composable
private fun UpgradeNoVersionPreview() {
    UpgradePreview(minimumVersion = null)
}

@Preview(name = "Checking", showBackground = true)
@Composable
private fun UpgradeCheckingPreview() {
    UpgradePreview(minimumVersion = "1.4.0", checking = true)
}

@Composable
private fun UpgradePreview(minimumVersion: String?, checking: Boolean = false) {
    B4MTheme {
        Surface {
            UpgradeScreen(minimumVersion = minimumVersion, checking = checking, onTryAgain = {})
        }
    }
}
