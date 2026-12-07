package com.bike4mind.app.ui

import com.bike4mind.kit.sessions.SessionSummary
import java.text.Normalizer

/** Title search over the sessions already loaded in memory; there is no server-side notebook search yet. */
object SessionSearch {
    private val combiningMarks = Regex("\\p{Mn}+")

    /** The query without the whitespace around it; blank means "not searching". */
    fun normalized(query: String): String = query.trim()

    fun isActive(query: String): Boolean = normalized(query).isNotEmpty()

    /** Sessions whose title contains the query, ignoring case and diacritics; a blank query returns everything in order. */
    fun filter(sessions: List<SessionSummary>, query: String): List<SessionSummary> {
        val needle = fold(normalized(query))
        if (needle.isEmpty()) return sessions
        return sessions.filter { fold(it.title).contains(needle) }
    }

    private fun fold(text: String): String =
        Normalizer.normalize(text, Normalizer.Form.NFD).replace(combiningMarks, "").lowercase()
}
