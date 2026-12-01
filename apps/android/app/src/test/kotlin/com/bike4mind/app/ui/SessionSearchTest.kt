package com.bike4mind.app.ui

import com.bike4mind.kit.sessions.SessionSummary
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class SessionSearchTest {
    private fun session(id: String, title: String) = SessionSummary(id, title, null, "2026-01-01T00:00:00Z")

    private val sessions = listOf(
        session("1", "Quarterly Budget"),
        session("2", "Caf\u00e9 menu ideas"),
        session("3", "Trip to Lisbon"),
    )

    private fun ids(query: String) = SessionSearch.filter(sessions, query).map { it.id }

    @Test
    fun emptyQueryReturnsEverythingInOrder() = assertEquals(listOf("1", "2", "3"), ids(""))

    @Test
    fun whitespaceOnlyQueryIsNotASearch() {
        assertFalse(SessionSearch.isActive("  \n "))
        assertEquals(listOf("1", "2", "3"), ids("   "))
    }

    @Test
    fun matchingIgnoresCase() = assertEquals(listOf("1"), ids("BUDGET"))

    @Test
    fun matchingIgnoresDiacriticsBothWays() {
        assertEquals(listOf("2"), ids("cafe"))
        assertEquals(listOf("2"), ids("caf\u00e9"))
    }

    @Test
    fun surroundingWhitespaceIsTrimmed() = assertEquals(listOf("3"), ids("  lisbon "))

    @Test
    fun noMatchReturnsEmpty() = assertTrue(ids("zzz").isEmpty())
}
