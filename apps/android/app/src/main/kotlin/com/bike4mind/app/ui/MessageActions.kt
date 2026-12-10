package com.bike4mind.app.ui

import android.content.ActivityNotFoundException
import android.content.ClipData
import android.content.Context
import android.content.Intent
import android.os.Build
import android.os.TransactionTooLargeException
import android.widget.Toast
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.layout.Box
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.Clipboard
import androidx.compose.ui.platform.ClipEntry
import androidx.compose.ui.platform.LocalClipboard
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.CustomAccessibilityAction
import androidx.compose.ui.semantics.customActions
import androidx.compose.ui.semantics.onLongClick
import androidx.compose.ui.semantics.semantics
import com.bike4mind.app.R
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.launch

/** A plain-text share sheet; the text-only sibling of media/MediaFiles.kt shareIntent. */
fun shareTextIntent(text: String, chooserTitle: String): Intent =
    Intent.createChooser(Intent(Intent.ACTION_SEND).setType("text/plain").putExtra(Intent.EXTRA_TEXT, text), chooserTitle)

/** Copy to the clipboard and share as text: the one path for a single message and for a whole transcript. */
class MessageActions internal constructor(
    private val context: Context,
    private val clipboard: Clipboard,
    private val scope: CoroutineScope,
    private val onProblem: (String) -> Unit,
) {
    // Text past the binder buffer fails as a RuntimeException wrapping TransactionTooLargeException.
    fun copy(text: String) {
        scope.launch {
            try {
                clipboard.setClipEntry(ClipEntry(ClipData.newPlainText(context.getString(R.string.app_name), text)))
            } catch (e: CancellationException) {
                throw e
            } catch (e: RuntimeException) {
                if (!e.isTooLarge()) throw e
                onProblem(context.getString(R.string.message_too_large))
                return@launch
            }
            // Android 13 and later confirm a copy themselves; a second announcement would double up.
            if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) {
                Toast.makeText(context, R.string.chat_copied, Toast.LENGTH_SHORT).show()
            }
        }
    }

    fun share(text: String, chooserTitle: String = context.getString(R.string.message_action_share)) {
        try {
            context.startActivity(shareTextIntent(text, chooserTitle))
        } catch (_: ActivityNotFoundException) {
            onProblem(context.getString(R.string.message_share_no_app))
        } catch (e: RuntimeException) {
            if (!e.isTooLarge()) throw e
            onProblem(context.getString(R.string.message_too_large))
        }
    }
}

private fun Throwable.isTooLarge(): Boolean = generateSequence(this) { it.cause }.any { it is TransactionTooLargeException }

@Composable
fun rememberMessageActions(onProblem: (String) -> Unit = {}): MessageActions {
    val context = LocalContext.current
    val clipboard = LocalClipboard.current
    val scope = rememberCoroutineScope()
    val problem by rememberUpdatedState(onProblem)
    return remember(context, clipboard, scope) { MessageActions(context, clipboard, scope) { problem(it) } }
}

/**
 * Long-press (or the TalkBack actions) on [content] offers Copy and Share for [text]. A null [text] leaves
 * [content] untouched: no gesture, no actions, as for a reply still streaming. A non-null [onSelectText] adds
 * a Select text item; [longPress] false drops only the gesture, so a SelectionContainer inside can own it.
 */
@Composable
internal fun MessageActionsBox(
    text: String?,
    actions: MessageActions,
    modifier: Modifier = Modifier,
    onSelectText: (() -> Unit)? = null,
    longPress: Boolean = true,
    content: @Composable () -> Unit,
) {
    if (text == null) {
        Box(modifier) { content() }
        return
    }
    var expanded by remember { mutableStateOf(false) }
    val haptics = LocalHapticFeedback.current
    val copyLabel = stringResource(R.string.message_action_copy)
    val shareLabel = stringResource(R.string.message_action_share)
    val menuLabel = stringResource(R.string.message_actions_label)
    // detectTapGestures rather than combinedClickable: a click action would be announced with nothing behind it,
    // and links inside the content still take their own taps first.
    Box(
        modifier
            .then(
                if (longPress) {
                    Modifier.pointerInput(text) {
                        detectTapGestures(onLongPress = {
                            haptics.performHapticFeedback(HapticFeedbackType.LongPress)
                            expanded = true
                        })
                    }
                } else {
                    Modifier
                },
            )
            .semantics {
                customActions = listOf(
                    CustomAccessibilityAction(copyLabel) { actions.copy(text); true },
                    CustomAccessibilityAction(shareLabel) { actions.share(text); true },
                )
                onLongClick(menuLabel) { expanded = true; true }
            },
    ) {
        content()
        DropdownMenu(expanded = expanded, onDismissRequest = { expanded = false }) {
            DropdownMenuItem(
                text = { Text(copyLabel) },
                onClick = { expanded = false; actions.copy(text) },
                modifier = Modifier.testTag("message-menu-copy"),
            )
            DropdownMenuItem(
                text = { Text(shareLabel) },
                onClick = { expanded = false; actions.share(text) },
                modifier = Modifier.testTag("message-menu-share"),
            )
            if (onSelectText != null) {
                DropdownMenuItem(
                    text = { Text(stringResource(R.string.message_action_select)) },
                    onClick = { expanded = false; onSelectText() },
                    modifier = Modifier.testTag("message-menu-select"),
                )
            }
        }
    }
}
