package com.bike4mind.app.ui

import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.hapticfeedback.HapticFeedback
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.test.junit4.createComposeRule
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [36])
class RefreshHapticTest {
    @get:Rule
    val compose = createComposeRule()

    private class RecordingHaptics : HapticFeedback {
        val played = mutableListOf<HapticFeedbackType>()

        override fun performHapticFeedback(hapticFeedbackType: HapticFeedbackType) {
            played += hapticFeedbackType
        }
    }

    private val haptics = RecordingHaptics()
    private var refreshing by mutableStateOf(false)
    private var failed by mutableStateOf(false)
    private var pullStartsRefresh = true
    private lateinit var pull: () -> Unit

    private fun show(initiallyRefreshing: Boolean = false) {
        refreshing = initiallyRefreshing
        compose.setContent {
            CompositionLocalProvider(LocalHapticFeedback provides haptics) {
                pull = rememberRefreshHaptic(refreshing, failed) { if (pullStartsRefresh) refreshing = true }
            }
        }
        compose.waitForIdle()
    }

    private fun settle(asFailure: Boolean = false) {
        compose.runOnIdle {
            failed = asFailure
            refreshing = false
        }
        compose.waitForIdle()
    }

    @Test
    fun theInitialLoadSettlingIsSilent() {
        show(initiallyRefreshing = true)

        settle()

        assertEquals(emptyList<HapticFeedbackType>(), haptics.played)
    }

    @Test
    fun aPulledRefreshTicksConfirmOnceWhenItSettles() {
        show()

        compose.runOnIdle { pull() }
        compose.waitForIdle()
        settle()

        assertEquals(listOf(HapticFeedbackType.Confirm), haptics.played)
    }

    @Test
    fun aPulledRefreshThatFailsTicksReject() {
        show()

        compose.runOnIdle { pull() }
        compose.waitForIdle()
        settle(asFailure = true)

        assertEquals(listOf(HapticFeedbackType.Reject), haptics.played)
    }

    @Test
    fun aLaterReloadThatWasNotPulledIsSilent() {
        show()
        compose.runOnIdle { pull() }
        compose.waitForIdle()
        settle()

        compose.runOnIdle { refreshing = true }
        compose.waitForIdle()
        settle()

        assertEquals(listOf(HapticFeedbackType.Confirm), haptics.played)
    }

    @Test
    fun aPullThatNeverStartsARefreshDisarms() {
        show()
        pullStartsRefresh = false
        compose.runOnIdle { pull() }
        compose.waitForIdle()
        compose.mainClock.advanceTimeBy(1_100)
        compose.waitForIdle()

        compose.runOnIdle { refreshing = true }
        compose.waitForIdle()
        settle()

        assertEquals(emptyList<HapticFeedbackType>(), haptics.played)
    }
}
