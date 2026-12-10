package com.bike4mind.app.ui

import androidx.compose.foundation.layout.Box
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import com.bike4mind.app.R

/** The chat top bar's overflow: Copy transcript and Share transcript, both off while one is being fetched. */
@Composable
internal fun ChatOverflowMenu(busy: Boolean, onCopy: () -> Unit, onShare: () -> Unit) {
    var expanded by remember { mutableStateOf(false) }
    Box {
        TopBarIconButton(
            R.drawable.ic_more_vert,
            stringResource(R.string.chat_more_options),
            onClick = { expanded = true },
            modifier = Modifier.testTag("chat-overflow-btn"),
        )
        DropdownMenu(expanded = expanded, onDismissRequest = { expanded = false }) {
            DropdownMenuItem(
                text = { Text(stringResource(R.string.transcript_copy)) },
                onClick = { expanded = false; onCopy() },
                enabled = !busy,
                modifier = Modifier.testTag("chat-overflow-copy-transcript"),
            )
            DropdownMenuItem(
                text = { Text(stringResource(R.string.transcript_share)) },
                onClick = { expanded = false; onShare() },
                enabled = !busy,
                modifier = Modifier.testTag("chat-overflow-share-transcript"),
            )
        }
    }
}
