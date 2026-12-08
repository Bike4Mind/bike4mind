package com.bike4mind.app.ui

import androidx.compose.foundation.lazy.LazyListScope
import androidx.compose.material3.Text
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.assert
import androidx.compose.ui.test.assertHasClickAction
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsNotSelected
import androidx.compose.ui.test.assertIsSelected
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performTextInput
import com.bike4mind.app.R
import com.bike4mind.kit.artifacts.ArtifactError
import com.bike4mind.kit.sessions.SessionSummary
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [36])
class SessionListBodyTest {
    @get:Rule
    val compose = createComposeRule()

    private fun session(id: String, title: String) = SessionSummary(id, title, "claude-sonnet-4", "2026-01-01T00:00:00Z")

    private val sessions = listOf(session("1", "Trip planning"), session("2", "Quarterly metrics review"), session("3", "Recipe ideas"))

    private fun show(
        state: SessionListState = SessionListState(sessions = sessions),
        opened: MutableList<String> = mutableListOf(),
        loadMore: () -> Unit = {},
        refresh: () -> Unit = {},
        leadingItems: LazyListScope.() -> Unit = {},
        selectedId: String? = null,
    ) = compose.setContent {
        SessionListBody(state = state, onOpen = { opened += it }, onLoadMore = loadMore, onRefresh = refresh, leadingItems = leadingItems, selectedId = selectedId)
    }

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

    @Test
    fun aLoadedEmptyListShowsTheEmptyState() {
        show(SessionListState(loaded = true))
        compose.onNodeWithTag("sessions-empty").assertIsDisplayed()
        compose.onNodeWithText("No chats yet").assertIsDisplayed()
    }

    @Test
    fun theInitialStateShowsNoEmptyState() {
        show(SessionListState())
        compose.onNodeWithTag("sessions-empty").assertDoesNotExist()
    }

    @Test
    fun theEmptyStateKeepsTheLeadingItems() {
        show(SessionListState(loaded = true), leadingItems = { item { Text("Pending share", modifier = Modifier.testTag("leading-item")) } })
        compose.onNodeWithTag("leading-item").assertIsDisplayed()
        compose.onNodeWithTag("sessions-empty").assertExists()
    }

    @Test
    fun searchingAnEmptyListKeepsTheEmptyState() {
        show(SessionListState(loaded = true))
        compose.onNodeWithTag("sessions-search-field").performTextInput("trip")
        compose.onNodeWithTag("sessions-no-matches").assertDoesNotExist()
        compose.onNodeWithTag("sessions-empty").assertIsDisplayed()
    }

    @Test
    fun aFailedFirstLoadShowsTheErrorAndTryAgainRefreshes() {
        var refreshes = 0
        show(SessionListState(loadFailed = true, failedOnFirstPage = true), refresh = { refreshes++ })
        compose.onNodeWithTag("sessions-error").assertIsDisplayed()
        compose.onNodeWithTag("sessions-empty").assertDoesNotExist()
        compose.onNodeWithTag("sessions-retry-btn").performClick()
        assertEquals(1, refreshes)
    }

    @Test
    fun aFailedRefreshWithRowsKeepsThemAndRetriesTheFirstPage() {
        var refreshes = 0
        var loads = 0
        show(SessionListState(sessions = sessions, loadFailed = true, failedOnFirstPage = true), loadMore = { loads++ }, refresh = { refreshes++ })
        compose.onNodeWithText("Trip planning").assertIsDisplayed()
        compose.onNodeWithTag("sessions-error").assertDoesNotExist()
        compose.onNodeWithTag("sessions-error-inline").assertIsDisplayed()
        compose.onNodeWithTag("sessions-retry-btn").performClick()
        assertEquals(1, refreshes)
        assertEquals(0, loads)
    }

    @Test
    fun aFailedNextPageRetriesThatPage() {
        var refreshes = 0
        var loads = 0
        show(SessionListState(sessions = sessions, nextCursor = "next", loadFailed = true), loadMore = { loads++ }, refresh = { refreshes++ })
        compose.waitForIdle()
        val sentinelLoads = loads
        compose.onNodeWithTag("sessions-retry-btn").performClick()
        assertEquals(sentinelLoads + 1, loads)
        assertEquals(0, refreshes)
    }

    @Test
    fun aFirstLoadShowsSkeletonRows() {
        show(SessionListState(loading = true, refreshing = true))
        compose.onNodeWithTag("sessions-skeleton").assertIsDisplayed()
        compose.onNodeWithContentDescription("Loading chats").assertExists()
        compose.onNodeWithTag("sessions-empty").assertDoesNotExist()
        compose.onNodeWithTag("sessions-error").assertDoesNotExist()
    }

    @Test
    fun refreshingALoadedEmptyListKeepsTheEmptyStateInsteadOfSkeletons() {
        show(SessionListState(loaded = true, loading = true, refreshing = true))
        compose.onNodeWithTag("sessions-empty").assertIsDisplayed()
        compose.onNodeWithTag("sessions-skeleton").assertDoesNotExist()
    }

    @Test
    fun loadingWithRowsShowsNoSkeleton() {
        show(SessionListState(sessions = sessions, loading = true, refreshing = true))
        compose.onNodeWithText("Trip planning").assertIsDisplayed()
        compose.onNodeWithTag("sessions-skeleton").assertDoesNotExist()
    }

    @Test
    fun theInitialStateShowsNoSkeletonOrError() {
        show(SessionListState())
        compose.onNodeWithTag("sessions-skeleton").assertDoesNotExist()
        compose.onNodeWithTag("sessions-error").assertDoesNotExist()
    }

    @Test
    fun aFailureRetryingCannotFixOffersNoTryAgain() {
        show(SessionListState(loadFailed = true, failedOnFirstPage = true, loadError = ArtifactError.NotFound))
        compose.onNodeWithTag("sessions-error").assertIsDisplayed()
        compose.onNodeWithTag("sessions-retry-btn").assertDoesNotExist()
        compose.onNodeWithText("Check your connection and try again.").assertDoesNotExist()
    }

    @Test
    fun aServerFailureOffersTryAgainWithoutBlamingTheConnection() {
        show(SessionListState(loadFailed = true, failedOnFirstPage = true, loadError = ArtifactError.Server(500)))
        compose.onNodeWithTag("sessions-retry-btn").assertIsDisplayed()
        compose.onNodeWithText("Check your connection and try again.").assertDoesNotExist()
    }

    @Test
    fun aRateLimitedFailureSaysSoAndOffersTryAgain() {
        show(SessionListState(loadFailed = true, failedOnFirstPage = true, loadError = ArtifactError.RateLimited))
        compose.onNodeWithText("Too many requests. Try again in a moment.").assertIsDisplayed()
        compose.onNodeWithText("Something went wrong on our side. Try again in a moment.").assertDoesNotExist()
        compose.onNodeWithTag("sessions-retry-btn").assertIsDisplayed()
    }

    @Test
    fun anInlineFailureRetryingCannotFixOffersNoTryAgain() {
        show(SessionListState(sessions = sessions, loadFailed = true, failedOnFirstPage = true, loadError = ArtifactError.Unreadable))
        compose.onNodeWithTag("sessions-error-inline").assertIsDisplayed()
        compose.onNodeWithTag("sessions-retry-btn").assertDoesNotExist()
    }

    @Test
    fun theFullHeightNoticesDropTheDefaultModelRow() {
        show(SessionListState(loadFailed = true, failedOnFirstPage = true, defaultModel = "claude-sonnet-4"))
        compose.onNodeWithText("Default model: claude-sonnet-4").assertDoesNotExist()
        compose.onNodeWithTag("sessions-retry-btn").assertIsDisplayed()
    }

    @Test
    fun anEmptyPageWithMoreToComeIsNotTheEmptyState() {
        show(SessionListState(loaded = true, nextCursor = "next"))
        compose.onNodeWithTag("sessions-empty").assertDoesNotExist()
    }

    private fun string(id: Int) = RuntimeEnvironment.getApplication().getString(id)

    private fun liveRegion(mode: LiveRegionMode) = SemanticsMatcher.expectValue(SemanticsProperties.LiveRegion, mode)

    @Test
    fun aRowIsAButtonThatSaysItOpensTheChat() {
        val opened = mutableListOf<String>()
        show(opened = opened)

        val row = compose.onNodeWithText("Trip planning")
        row.assert(SemanticsMatcher.expectValue(SemanticsProperties.Role, Role.Button))
        assertEquals(string(R.string.sessions_open_action), row.fetchSemanticsNode().config[SemanticsActions.OnClick].label)
        row.performClick()
        assertEquals(listOf("1"), opened)
    }

    @Test
    fun aFailedFirstLoadIsAnnouncedAssertively() {
        show(SessionListState(loadFailed = true, failedOnFirstPage = true))
        compose.onNodeWithText(string(R.string.sessions_load_failed)).assert(liveRegion(LiveRegionMode.Assertive))
    }

    @Test
    fun anInlineFailureIsAnnouncedAssertively() {
        show(SessionListState(sessions = sessions, loadFailed = true, failedOnFirstPage = true))
        compose.onNodeWithText(string(R.string.sessions_load_failed)).assert(liveRegion(LiveRegionMode.Assertive))
    }

    @Test
    fun aFailedRefreshLandsOnTheLiveRegionAlreadyOnScreen() {
        var state by mutableStateOf(SessionListState(sessions = sessions))
        compose.setContent { SessionListBody(state = state, onOpen = {}, onLoadMore = {}, onRefresh = {}, leadingItems = {}) }
        val before = compose.onNode(liveRegion(LiveRegionMode.Assertive)).fetchSemanticsNode()
        compose.onNodeWithTag("sessions-error-inline").assertDoesNotExist()

        state = SessionListState(sessions = sessions, loadFailed = true, failedOnFirstPage = true)

        val after = compose.onNodeWithText(string(R.string.sessions_load_failed)).assert(liveRegion(LiveRegionMode.Assertive)).fetchSemanticsNode()
        assertEquals(before.id, after.id)
    }
}
