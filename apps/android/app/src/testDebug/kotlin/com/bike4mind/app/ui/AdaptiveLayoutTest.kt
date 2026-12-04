package com.bike4mind.app.ui

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.height
import androidx.compose.material3.Text
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertWidthIsEqualTo
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.unit.dp
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [36])
class AdaptiveLayoutTest {
    @get:Rule
    val compose = createComposeRule()

    private fun widthClassShown(): WidthClass {
        var seen: WidthClass? = null
        compose.setContent { ProvideWidthClass { seen = LocalWidthClass.current } }
        compose.waitForIdle()
        return checkNotNull(seen)
    }

    private fun showCapped() = compose.setContent { Box(Modifier.readableWidth().height(10.dp).testTag("capped")) }

    @Test
    @Config(qualifiers = "w1280dp-h800dp-land")
    fun tabletLandscapeIsExpanded() {
        assertEquals(WidthClass.Expanded, widthClassShown())
    }

    @Test
    @Config(qualifiers = "w800dp-h1280dp-port")
    fun tabletPortraitIsMediumSoItStaysSinglePane() {
        assertEquals(WidthClass.Medium, widthClassShown())
    }

    @Test
    @Config(qualifiers = "w411dp-h891dp-port")
    fun phoneIsCompact() {
        assertEquals(WidthClass.Compact, widthClassShown())
    }

    @Test
    @Config(qualifiers = "w1280dp-h800dp-land")
    fun listDetailWithoutAChatShowsBothPanesAndThePlaceholder() {
        compose.setContent { ListDetailLayout(list = { Text("chats") }, detail = null) }
        compose.onNodeWithTag("adaptive-list-pane").assertIsDisplayed().assertWidthIsEqualTo(LIST_PANE_WIDTH)
        compose.onNodeWithTag("adaptive-detail-pane").assertIsDisplayed()
        compose.onNodeWithTag("adaptive-detail-placeholder").assertIsDisplayed()
    }

    @Test
    @Config(qualifiers = "w1280dp-h800dp-land")
    fun listDetailWithAChatShowsItInPlaceOfThePlaceholder() {
        compose.setContent { ListDetailLayout(list = { Text("chats") }, detail = { Box(Modifier.testTag("open-chat")) }) }
        compose.onNodeWithTag("adaptive-detail-pane").assertIsDisplayed()
        compose.onNodeWithTag("open-chat").assertExists()
        compose.onNodeWithTag("adaptive-detail-placeholder").assertDoesNotExist()
    }

    @Test
    @Config(qualifiers = "w1280dp-h800dp-land")
    fun readableWidthCapsWideWindows() {
        showCapped()
        compose.onNodeWithTag("capped").assertWidthIsEqualTo(CONTENT_MAX_WIDTH)
    }

    @Test
    @Config(qualifiers = "w411dp-h891dp-port")
    fun readableWidthLeavesAPhoneFullWidth() {
        showCapped()
        compose.onNodeWithTag("capped").assertWidthIsEqualTo(411.dp)
    }
}
