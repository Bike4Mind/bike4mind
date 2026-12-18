package com.bike4mind.app.ui

import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.hapticfeedback.HapticFeedback
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.test.junit4.createComposeRule
import com.bike4mind.kit.feedback.Haptic
import com.bike4mind.kit.feedback.HapticTrigger
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [36])
class PlayHapticTest {
    @get:Rule
    val compose = createComposeRule()

    private class RecordingHaptics : HapticFeedback {
        val played = mutableListOf<HapticFeedbackType>()

        override fun performHapticFeedback(hapticFeedbackType: HapticFeedbackType) {
            played += hapticFeedbackType
        }
    }

    private val haptics = RecordingHaptics()
    private var trigger by mutableStateOf<HapticTrigger?>(null)
    private var shown by mutableStateOf(true)

    private fun show(initial: HapticTrigger?) {
        trigger = initial
        compose.setContent {
            CompositionLocalProvider(LocalHapticFeedback provides haptics) {
                if (shown) PlayHaptic(trigger)
            }
        }
        compose.waitForIdle()
    }

    private fun update(block: () -> Unit) {
        compose.runOnIdle(block)
        compose.waitForIdle()
    }

    @Test
    fun theTriggerOnScreenWhenItOpensIsNotReplayed() {
        show(HapticTrigger(Haptic.FINISHED, 3))

        assertEquals(emptyList<HapticFeedbackType>(), haptics.played)
    }

    @Test
    fun eachNewSequencePlaysOnce() {
        show(null)

        update { trigger = HapticTrigger(Haptic.FINISHED, 1) }
        update { trigger = HapticTrigger(Haptic.FINISHED, 1) }
        update { trigger = HapticTrigger(Haptic.FINISHED, 2) }

        assertEquals(listOf(HapticFeedbackType.Confirm, HapticFeedbackType.Confirm), haptics.played)
    }

    @Test
    fun comingBackToTheScreenDoesNotReplay() {
        show(null)
        update { trigger = HapticTrigger(Haptic.FAILED, 1) }

        update { shown = false }
        update { shown = true }

        assertEquals(listOf(HapticFeedbackType.Reject), haptics.played)
    }
}
