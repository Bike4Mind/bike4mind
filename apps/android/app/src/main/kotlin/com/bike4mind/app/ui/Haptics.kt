package com.bike4mind.app.ui

import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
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
 * opening or rotating a screen never replays an old event; a screen that stays composed while its state collection
 * is paused (backgrounded) plays the latest event it missed once on resume.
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
 * FAILED when [failed]. Initial loads and background reloads stay silent. A refresh that starts and settles within
 * one frame is never seen as [refreshing], so a change in [failed] since the pull also counts as settled. A pull
 * that shows neither within [PULL_START_TIMEOUT_MS] disarms, ticking FAILED only if the screen is left [failed]
 * (a retry that failed again instantly), so a later unrelated load does not tick. [refreshing] must cover the whole
 * refresh, not only while the indicator shows: an error cleared as a hidden refresh starts would read as settled.
 */
@Composable
fun rememberRefreshHaptic(refreshing: Boolean, failed: Boolean, onRefresh: () -> Unit): () -> Unit {
    val feedback = LocalHapticFeedback.current
    val isRefreshing by rememberUpdatedState(refreshing)
    val hasFailed by rememberUpdatedState(failed)
    val currentOnRefresh by rememberUpdatedState(onRefresh)
    var pulls by remember { mutableIntStateOf(0) }
    var failedAtPull by remember { mutableStateOf(false) }
    LaunchedEffect(pulls) {
        if (pulls == 0) return@LaunchedEffect
        val seen = withTimeoutOrNull(PULL_START_TIMEOUT_MS) {
            snapshotFlow { isRefreshing || hasFailed != failedAtPull }.first { it }
        }
        if (seen == null) {
            if (hasFailed) feedback.perform(Haptic.FAILED)
            return@LaunchedEffect
        }
        snapshotFlow { isRefreshing }.first { !it }
        Haptic.refresh(wasRefreshing = true, refreshing = false, failed = hasFailed)?.let(feedback::perform)
    }
    return remember {
        {
            failedAtPull = hasFailed
            pulls++
            currentOnRefresh()
        }
    }
}
