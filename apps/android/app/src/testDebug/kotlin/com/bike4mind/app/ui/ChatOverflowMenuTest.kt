package com.bike4mind.app.ui

import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.test.assertIsEnabled
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.performClick
import androidx.compose.ui.unit.Density
import androidx.compose.ui.unit.dp
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [36])
class ChatOverflowMenuTest {
    @get:Rule
    val compose = createComposeRule()

    private val calls = mutableListOf<String>()

    private fun show(busy: Boolean = false, fontScale: Float = 1f) = compose.setContent {
        val density = LocalDensity.current
        CompositionLocalProvider(LocalDensity provides Density(density.density, fontScale)) {
            B4MTheme { ChatOverflowMenu(busy, onCopy = { calls += "copy" }, onShare = { calls += "share" }) }
        }
    }

    @Test
    fun theButtonIsLabelledAndKeepsAFullTouchTargetAtTheLargestFont() {
        show(fontScale = 2f)
        val button = compose.onNodeWithContentDescription("More options").fetchSemanticsNode()
        with(button.layoutInfo.density) {
            assertTrue(button.touchBoundsInRoot.width.toDp() >= 48.dp)
            assertTrue(button.touchBoundsInRoot.height.toDp() >= 48.dp)
        }
    }

    @Test
    fun eachItemFiresItsOwnCallback() {
        show()
        compose.onNodeWithTag("chat-overflow-btn").performClick()
        compose.onNodeWithTag("chat-overflow-copy-transcript").assertIsEnabled().performClick()
        compose.onNodeWithTag("chat-overflow-btn").performClick()
        compose.onNodeWithTag("chat-overflow-share-transcript").performClick()
        assertEquals(listOf("copy", "share"), calls)
    }

    @Test
    fun itemsAreOffWhileATranscriptIsLoading() {
        show(busy = true)
        compose.onNodeWithTag("chat-overflow-btn").performClick()
        compose.onNodeWithTag("chat-overflow-copy-transcript").assertIsNotEnabled()
        compose.onNodeWithTag("chat-overflow-share-transcript").assertIsNotEnabled()
    }
}
