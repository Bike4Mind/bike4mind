package com.bike4mind.app.ui

import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.assert
import androidx.compose.ui.test.assertHasClickAction
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsNotSelected
import androidx.compose.ui.test.assertIsSelected
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performTextInput
import com.bike4mind.kit.sessions.SessionSummary
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [36])
class SessionListBodyTest {
    @get:Rule
    val compose = createComposeRule()

    private fun session(id: String, title: String) = SessionSummary(id, title, "claude-sonnet-4", "2026-01-01T00:00:00Z")

    private val sessions = listOf(session("1", "Trip planning"), session("2", "Quarterly metrics review"), session("3", "Recipe ideas"))

    private fun show(state: SessionListState = SessionListState(sessions = sessions), opened: MutableList<String> = mutableListOf(), loadMore: () -> Unit = {}, selectedId: String? = null) =
        compose.setContent { SessionListBody(state = state, onOpen = { opened += it }, onLoadMore = loadMore, selectedId = selectedId) }

    @Test
    fun typingNarrowsTheListAndClearingRestoresIt() {
        show()
        compose.onNodeWithText("Trip planning").assertIsDisplayed()

        compose.onNodeWithTag("sessions-search-field").performTextInput("RECIPE")
        compose.onNodeWithText("Recipe ideas").assertIsDisplayed()
        compose.onNodeWithText("Trip planning").assertDoesNotExist()

        compose.onNodeWithTag("sessions-search-clear-btn").performClick()
        compose.onNodeWithText("Trip planning").assertIsDisplayed()
        compose.onNodeWithText("Recipe ideas").assertIsDisplayed()
        compose.onNodeWithTag("sessions-search-clear-btn").assertDoesNotExist()
    }

    @Test
    fun noMatchShowsTheEmptyResultState() {
        show()
        compose.onNodeWithTag("sessions-search-field").performTextInput("zzz")
        compose.onNodeWithTag("sessions-no-matches").assertIsDisplayed()
    }

    @Test
    fun aFilteredRowStillOpensItsSession() {
        val opened = mutableListOf<String>()
        show(opened = opened)
        compose.onNodeWithTag("sessions-search-field").performTextInput("quarterly")
        compose.onNodeWithText("Quarterly metrics review").performClick()
        assertEquals(listOf("2"), opened)
    }

    @Test
    fun morePagesKeepLoadingWhileAQueryHidesEveryLoadedRow() {
        // Enough rows that the load-more sentinel starts below the fold, so only the filter can bring it on screen.
        val manySessions = (1..60).map { session("row-$it", "Notebook $it") }
        var loads = 0
        show(SessionListState(sessions = manySessions, nextCursor = "next"), loadMore = { loads++ })
        compose.waitForIdle()
        assertEquals("the sentinel is off screen before any query", 0, loads)

        compose.onNodeWithTag("sessions-search-field").performTextInput("zzz")
        compose.waitForIdle()
        assertTrue("expected a page load while filtering", loads >= 1)
        compose.onNodeWithTag("sessions-no-matches").assertDoesNotExist()
    }

    @Test
    fun theSelectedSessionsRowIsMarkedSelected() {
        show(selectedId = "2")
        compose.onNodeWithTag("sessions-row-2").assertIsSelected()
        compose.onNodeWithTag("sessions-row-1").assertIsNotSelected()
        compose.onNodeWithTag("sessions-row-3").assertIsNotSelected()
    }

    @Test
    fun withoutASelectionRowsCarryNoSelectedState() {
        // The phone list: a screen reader should not announce every row as not selected.
        show()
        listOf("1", "2", "3").forEach {
            compose.onNodeWithTag("sessions-row-$it").assert(SemanticsMatcher.keyNotDefined(SemanticsProperties.Selected)).assertHasClickAction()
        }
    }
}
