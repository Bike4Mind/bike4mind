package com.bike4mind.app.ui

import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.hapticfeedback.HapticFeedback
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.platform.LocalHapticFeedback
import com.bike4mind.kit.feedback.Haptic
import com.bike4mind.kit.feedback.HapticTrigger

internal fun Haptic.feedbackType(): HapticFeedbackType = when (this) {
    Haptic.TAP, Haptic.STARTED -> HapticFeedbackType.ContextClick
    Haptic.NEEDS_ATTENTION -> HapticFeedbackType.LongPress
    Haptic.FINISHED -> HapticFeedbackType.Confirm
    Haptic.FAILED -> HapticFeedbackType.Reject
}

/** Goes through View.performHapticFeedback, so the system touch-feedback setting still decides whether it plays. */
internal fun HapticFeedback.perform(haptic: Haptic) = performHapticFeedback(haptic.feedbackType())

/**
 * Plays each new [trigger] once. The sequence on screen when this enters composition counts as already played, so
 * opening a screen, rotating or coming back to it never replays an old event.
 */
@Composable
fun PlayHaptic(trigger: HapticTrigger?) {
    val feedback = LocalHapticFeedback.current
    var lastPlayed by remember { mutableIntStateOf(trigger?.sequence ?: 0) }
    LaunchedEffect(trigger) {
        if (trigger != null && trigger.sequence > lastPlayed) {
            lastPlayed = trigger.sequence
            feedback.perform(trigger.haptic)
        }
    }
}
