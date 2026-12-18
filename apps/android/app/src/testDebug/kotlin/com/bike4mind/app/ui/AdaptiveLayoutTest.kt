package com.bike4mind.app.ui

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.test.assertTextEquals
import androidx.compose.ui.test.junit4.StateRestorationTester
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performSemanticsAction
import androidx.compose.ui.text.TextLayoutResult
import com.bike4mind.kit.artifacts.ArtifactDetail
import com.bike4mind.kit.artifacts.ArtifactSummary
import com.bike4mind.kit.artifacts.ArtifactType
import java.time.Instant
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
        compose.setContent { ListDetailLayout(twoPane = true, list = { Text("chats") }, detail = null) }
        compose.onNodeWithTag("adaptive-list-pane").assertIsDisplayed().assertWidthIsEqualTo(LIST_PANE_WIDTH)
        compose.onNodeWithTag("adaptive-detail-pane").assertIsDisplayed()
        compose.onNodeWithTag("adaptive-detail-placeholder").assertIsDisplayed()
    }

    @Test
    @Config(qualifiers = "w1280dp-h800dp-land")
    fun listDetailWithAChatShowsItInPlaceOfThePlaceholder() {
        compose.setContent { ListDetailLayout(twoPane = true, list = { Text("chats") }, detail = { Box(Modifier.testTag("open-chat")) }) }
        compose.onNodeWithTag("adaptive-detail-pane").assertIsDisplayed()
        compose.onNodeWithTag("open-chat").assertExists()
        compose.onNodeWithTag("adaptive-detail-placeholder").assertDoesNotExist()
    }

    @Test
    @Config(qualifiers = "w411dp-h891dp-port")
    fun onePaneShowsTheListFullWidthAndNoPlaceholder() {
        compose.setContent { ListDetailLayout(twoPane = false, list = { Box(Modifier.fillMaxSize().testTag("chats")) }, detail = null) }
        compose.onNodeWithTag("chats").assertWidthIsEqualTo(411.dp)
        compose.onNodeWithTag("adaptive-detail-placeholder").assertDoesNotExist()
    }

    @Test
    @Config(qualifiers = "w1280dp-h800dp-land")
    fun anOpenChatKeepsItsSavedStateWhenTwoPanesBecomeOne() {
        var twoPane by mutableStateOf(true)
        val restoration = StateRestorationTester(compose)
        restoration.setContent { ListDetailLayout(twoPane = twoPane, list = { Counter("list") }, detail = { Counter("chat") }) }
        compose.onNodeWithTag("chat").performClick()
        twoPane = false
        restoration.emulateSavedInstanceStateRestore()
        compose.onNodeWithTag("list").assertDoesNotExist()
        compose.onNodeWithTag("chat").assertTextEquals("chat 1")
    }

    @Test
    @Config(qualifiers = "w1280dp-h800dp-land")
    fun theListKeepsItsSavedStateWhenOnePaneBecomesTwo() {
        var twoPane by mutableStateOf(false)
        val restoration = StateRestorationTester(compose)
        restoration.setContent { ListDetailLayout(twoPane = twoPane, list = { Counter("list") }, detail = null) }
        compose.onNodeWithTag("list").performClick()
        twoPane = true
        restoration.emulateSavedInstanceStateRestore()
        compose.onNodeWithTag("list").assertTextEquals("list 1")
    }

    @Test
    @Config(qualifiers = "w1280dp-h800dp-land")
    fun centeredContentIsCappedSoNoticesAndSpinnersReadAsAColumn() {
        compose.setContent { Centered(tag = "centered") { Box(Modifier.fillMaxWidth().height(10.dp).testTag("centered-content")) } }
        compose.onNodeWithTag("centered-content").assertWidthIsEqualTo(CONTENT_MAX_WIDTH)
    }

    @Test
    @Config(qualifiers = "w1280dp-h800dp-land")
    fun textArtifactsAreCapped() {
        val detail = ArtifactDetail(ArtifactSummary("a", ArtifactType.CODE, "Code", null, 1, Instant.EPOCH), "x ".repeat(2000))
        compose.setContent { ArtifactBody(detail, openFullVersion = {}, onOpenLink = {}) }
        // The node itself fills the pane; the text inside it is laid out to the capped width.
        val layouts = mutableListOf<TextLayoutResult>()
        compose.onNodeWithTag("artifact-detail-text").performSemanticsAction(SemanticsActions.GetTextLayoutResult) { it(layouts) }
        val width = with(compose.density) { layouts.single().size.width.toDp() }
        assertEquals((CONTENT_MAX_WIDTH - Spacing.m * 2).value, width.value, 1f)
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

    @Test
    fun panesKeepSavedStateUnderAnOverlayAndDropItForAnAccountScreen() {
        var covered by mutableStateOf(false)
        var forget by mutableStateOf(false)
        compose.setContent {
            val panes = rememberPaneState(owner = Unit, forget = forget)
            if (covered) Text("overlay") else panes.Panes { Counter("chat") }
        }
        compose.onNodeWithTag("chat").performClick()
        compose.onNodeWithTag("chat").assertTextEquals("chat 1")

        covered = true
        compose.waitForIdle()
        covered = false
        compose.onNodeWithTag("chat").assertTextEquals("chat 1")

        covered = true
        forget = true
        compose.waitForIdle()
        forget = false
        covered = false
        compose.onNodeWithTag("chat").assertTextEquals("chat 0")
    }

    @Composable
    private fun Counter(tag: String) {
        var taps by rememberSaveable { mutableIntStateOf(0) }
        Text("$tag $taps", modifier = Modifier.clickable { taps++ }.testTag(tag))
    }
}
