package com.bike4mind.app.ui

import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import androidx.compose.ui.hapticfeedback.HapticFeedback
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.platform.LocalHapticFeedback
import com.bike4mind.kit.feedback.Haptic
import com.bike4mind.kit.feedback.HapticTrigger
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.withTimeoutOrNull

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

private const val PULL_START_TIMEOUT_MS = 1_000L

/**
 * Wraps a pull-to-refresh [onRefresh] so the refresh that pull starts ticks once when it settles: FINISHED, or
 * FAILED when [failed]. Initial loads and background reloads stay silent, and a pull that never starts a refresh
 * disarms after [PULL_START_TIMEOUT_MS] so a later unrelated load does not tick.
 */
@Composable
fun rememberRefreshHaptic(refreshing: Boolean, failed: Boolean, onRefresh: () -> Unit): () -> Unit {
    val feedback = LocalHapticFeedback.current
    val isRefreshing by rememberUpdatedState(refreshing)
    val hasFailed by rememberUpdatedState(failed)
    val currentOnRefresh by rememberUpdatedState(onRefresh)
    var pulls by remember { mutableIntStateOf(0) }
    LaunchedEffect(pulls) {
        if (pulls == 0) return@LaunchedEffect
        withTimeoutOrNull(PULL_START_TIMEOUT_MS) { snapshotFlow { isRefreshing }.first { it } } ?: return@LaunchedEffect
        snapshotFlow { isRefreshing }.first { !it }
        Haptic.refresh(wasRefreshing = true, refreshing = false, failed = hasFailed)?.let(feedback::perform)
    }
    return remember {
        {
            pulls++
            currentOnRefresh()
        }
    }
}
