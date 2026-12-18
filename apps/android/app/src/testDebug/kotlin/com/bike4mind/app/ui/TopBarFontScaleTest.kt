package com.bike4mind.app.ui

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.width
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.test.getUnclippedBoundsInRoot
import androidx.compose.ui.test.junit4.StateRestorationTester
import androidx.compose.ui.test.performClick
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TopAppBar
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.test.SemanticsNodeInteraction
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performSemanticsAction
import androidx.compose.ui.text.TextLayoutResult
import androidx.compose.ui.text.input.TextFieldValue
import androidx.compose.ui.unit.Density
import androidx.compose.ui.unit.dp
import com.bike4mind.app.R
import com.bike4mind.kit.sessions.SessionSummary
import androidx.compose.ui.text.style.TextOverflow
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/** Android 14's largest font size is a 2x scale; these hold the layouts that would clip or crowd there. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [36])
class TopBarFontScaleTest {
    @get:Rule
    val compose = createComposeRule()

    private val longTitle = "A notebook title long enough to need more than one line at the largest font size"

    private fun atMaxFontScale(content: @Composable () -> Unit) = compose.setContent {
        val density = LocalDensity.current
        CompositionLocalProvider(LocalDensity provides Density(density.density, fontScale = 2f)) { B4MTheme { content() } }
    }

    private fun SemanticsNodeInteraction.layout(): TextLayoutResult {
        val results = mutableListOf<TextLayoutResult>()
        performSemanticsAction(SemanticsActions.GetTextLayoutResult) { it(results) }
        return results.single()
    }

    @OptIn(ExperimentalMaterial3Api::class)
    @Test
    fun aLongTitleStaysOnOneLineAndEveryActionStaysOnScreen() {
        val labels = listOf("Brief", "Artifacts", "Studio", "Settings")
        atMaxFontScale {
            TopAppBar(
                title = { TopBarTitle(longTitle) },
                actions = { labels.forEach { TopBarIconButton(R.drawable.ic_settings, it, onClick = {}) } },
            )
        }

        val title = compose.onNodeWithText(longTitle, useUnmergedTree = true).layout()
        assertEquals(1, title.lineCount)
        assertEquals(1, title.layoutInput.maxLines)
        assertEquals(TextOverflow.Ellipsis, title.layoutInput.overflow)
        labels.forEach { compose.onNodeWithContentDescription(it).assertIsDisplayed() }
    }

    @Test
    fun aLongSessionTitleAndModelStayOnOneLine() {
        val model = "a-model-name-long-enough-to-wrap-at-the-largest-font-size-too"
        atMaxFontScale {
            SessionListBody(
                state = SessionListState(sessions = listOf(SessionSummary("1", longTitle, model, "2026-01-01T00:00:00Z"))),
                onOpen = {},
                onLoadMore = {},
                onRefresh = {},
            )
        }

        // The row is clickable, so it merges both texts; read each Text node on its own.
        listOf(longTitle, model).forEach { text ->
            val layout = compose.onNodeWithText(text, useUnmergedTree = true).layout()
            assertEquals(1, layout.lineCount)
            assertEquals(1, layout.layoutInput.maxLines)
            assertEquals(TextOverflow.Ellipsis, layout.layoutInput.overflow)
        }
    }

    // A 1080px-wide phone at display density 600 and 546 (about the largest display size), font scale 2.
    @Test
    @Config(qualifiers = "w288dp-h640dp")
    // Native graphics, or Robolectric measures every glyph as 1px wide and nothing ever crowds.
    @GraphicsMode(GraphicsMode.Mode.NATIVE)
    fun theComposerKeepsAReadableFieldAtTheLargestDisplaySize() = assertComposerFieldIsReadable()

    @Test
    @Config(qualifiers = "w316dp-h640dp")
    @GraphicsMode(GraphicsMode.Mode.NATIVE)
    fun theComposerKeepsAReadableFieldAtALargeDisplaySize() = assertComposerFieldIsReadable()

    private fun assertComposerFieldIsReadable() {
        atMaxFontScale {
            ComposerBar(tools = {
                TextButton(onClick = {}) { Text("Attach") }
                TextButton(onClick = {}) { Text("Agent") }
            }) {
                ComposerInput(draft = TextFieldValue(), onDraftChange = {}, placeholder = "Message", canSend = true, onSend = {})
            }
        }

        compose.onNodeWithTag("chat-composer-send").assertIsDisplayed()
        val fieldWidth = compose.onNodeWithTag("chat-composer-field").fetchSemanticsNode().size.width
        assertTrue("field is $fieldWidth px", fieldWidth >= with(compose.density) { 180.dp.roundToPx() })
        val hint = compose.onNodeWithText("Message", useUnmergedTree = true).layout()
        assertEquals("the hint wraps", 1, hint.lineCount)
        assertEquals(1, hint.layoutInput.maxLines)
        assertFalse("the hint is cut short", hint.isLineEllipsized(0))
    }

    @Test
    @Config(qualifiers = "w360dp-h640dp")
    fun theComposerKeepsOneRowOnA360dpPhoneAtTheDefaultFontSize() {
        compose.setContent {
            B4MTheme {
                ComposerBar(tools = { TextButton(onClick = {}) { Text("Attach") } }) { Text("field") }
            }
        }
        val tools = compose.onNodeWithText("Attach").getUnclippedBoundsInRoot()
        assertTrue("the field sits beside the tools", compose.onNodeWithText("field").getUnclippedBoundsInRoot().top < tools.bottom)
    }

    @Test
    @Config(qualifiers = "w600dp-h800dp")
    fun theComposerToolsKeepTheirSavedStateWhenARotationSwitchesTheArrangement() {
        var width by mutableStateOf(300.dp)
        val restoration = StateRestorationTester(compose)
        restoration.setContent {
            B4MTheme {
                Box(Modifier.width(width)) {
                    ComposerBar(tools = {
                        var taps by rememberSaveable { mutableIntStateOf(0) }
                        TextButton(onClick = { taps++ }) { Text("taps $taps") }
                    }) { Text("field") }
                }
            }
        }
        compose.onNodeWithText("taps 0").performClick()
        val narrowTools = compose.onNodeWithText("taps 1").getUnclippedBoundsInRoot()
        assertTrue("narrow puts the field below the tools", compose.onNodeWithText("field").getUnclippedBoundsInRoot().top >= narrowTools.bottom)

        width = 500.dp
        restoration.emulateSavedInstanceStateRestore()

        val wideTools = compose.onNodeWithText("taps 1").assertIsDisplayed().getUnclippedBoundsInRoot()
        assertTrue("wide puts the field beside the tools", compose.onNodeWithText("field").getUnclippedBoundsInRoot().top < wideTools.bottom)
    }
}
