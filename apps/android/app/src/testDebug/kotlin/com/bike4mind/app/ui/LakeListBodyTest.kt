package com.bike4mind.app.ui

import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import com.bike4mind.kit.lakes.Lake
import com.bike4mind.kit.lakes.LakeDetailState
import com.bike4mind.kit.lakes.LakeError
import com.bike4mind.kit.lakes.LakeFile
import com.bike4mind.kit.lakes.LakeListState
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [36])
class LakeListBodyTest {
    @get:Rule
    val compose = createComposeRule()

    private val lakes = listOf(
        Lake("a", "Research notes", builtIn = false, fileCount = 1, totalSizeBytes = 10, isPublic = false, canManage = true),
        Lake("b", "Product docs", builtIn = true, fileCount = 12, totalSizeBytes = 2048, isPublic = true, canManage = false),
    )

    private fun showList(state: LakeListState, opened: MutableList<String> = mutableListOf(), refreshes: IntArray = IntArray(1)) {
        compose.setContent { LakeListContent(state = state, onRefresh = { refreshes[0]++ }, onOpen = { opened += it }) }
    }

    @Test
    fun aFirstLoadShowsTheSpinner() {
        showList(LakeListState(loading = true))
        compose.onNodeWithTag("lakes-loading").assertIsDisplayed()
    }

    @Test
    fun noLakesShowsTheEmptyNotice() {
        showList(LakeListState(loaded = true))
        compose.onNodeWithTag("lakes-empty").assertIsDisplayed()
    }

    @Test
    fun aFailedLoadOffersARetry() {
        val refreshes = IntArray(1)
        showList(LakeListState(error = LakeError.Offline), refreshes = refreshes)
        compose.onNodeWithTag("lakes-error").assertIsDisplayed()
        compose.onNodeWithTag("lakes-retry-btn").performClick()
        assertEquals(1, refreshes[0])
    }

    @Test
    fun rowsShowNameFileCountAndTheBuiltInBadge() {
        val opened = mutableListOf<String>()
        showList(LakeListState(lakes = lakes, loaded = true), opened)
        compose.onNodeWithText("Research notes", useUnmergedTree = true).assertIsDisplayed()
        compose.onNodeWithText("1 file", useUnmergedTree = true).assertIsDisplayed()
        compose.onNodeWithText("12 files", useUnmergedTree = true).assertIsDisplayed()
        compose.onNodeWithTag("lakes-built-in-b", useUnmergedTree = true).assertIsDisplayed()
        compose.onNodeWithTag("lakes-built-in-a", useUnmergedTree = true).assertDoesNotExist()
        compose.onNodeWithTag("lakes-row-b").performClick()
        assertEquals(listOf("b"), opened)
    }

    @Test
    fun aFailedNextPageKeepsTheFilesAndRetriesFromTheFooter() {
        val retries = IntArray(1)
        val files = listOf(LakeFile("f1", "notes.md", "text/markdown", 100, null, null, null))
        compose.setContent {
            LakeDetailContent(
                state = LakeDetailState(lake = lakes[0], files = files, nextCursor = "c1", loaded = true, moreError = LakeError.Server(500)),
                onRefresh = {},
                onLoadMore = {},
                onRetryLoadMore = { retries[0]++ },
                onOpen = null,
            )
        }
        compose.onNodeWithText("notes.md", useUnmergedTree = true).assertIsDisplayed()
        compose.onNodeWithTag("lake-load-more-retry-btn").performClick()
        assertEquals(1, retries[0])
    }
}
