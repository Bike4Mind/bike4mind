package com.bike4mind.app.ui

import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.test.assertIsEnabled
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.performClick
import com.bike4mind.app.R
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [36])
class TopBarButtonsTest {
    @get:Rule
    val compose = createComposeRule()

    @Test
    fun theLabelNamesTheButtonAndAClickFiresOnce() {
        var clicks = 0
        compose.setContent {
            B4MTheme { TopBarIconButton(R.drawable.ic_settings, "Settings", { clicks++ }, Modifier.testTag("top-bar-icon-btn")) }
        }

        compose.onNodeWithContentDescription("Settings").assertIsEnabled().performClick()

        assertEquals(1, clicks)
    }

    @Test
    fun aDisabledButtonIgnoresClicks() {
        var clicks = 0
        compose.setContent {
            B4MTheme { TopBarIconButton(R.drawable.ic_settings, "Settings", { clicks++ }, enabled = false) }
        }

        compose.onNodeWithContentDescription("Settings").assertIsNotEnabled().performClick()

        assertEquals(0, clicks)
    }

    @Test
    fun theBackButtonIsNamedBackAndFiresOnce() {
        var clicks = 0
        compose.setContent { B4MTheme { TopBarBackButton(onClick = { clicks++ }) } }

        compose.onNodeWithContentDescription(RuntimeEnvironment.getApplication().getString(R.string.action_back)).performClick()

        assertEquals(1, clicks)
    }
}
