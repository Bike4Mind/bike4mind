package com.bike4mind.kit.sessions

/** A whole notebook ready to format; [partial] when paging stopped before the last turn. */
data class TranscriptExport(val title: String, val quests: List<Quest>, val partial: Boolean)

/**
 * Plain text for Copy/Share transcript: a `# <title>` heading, then `You:` / `Assistant:` sections with the
 * markdown kept as written. Must stay identical to the iOS TranscriptExport in apps/ios B4MKit Sessions, apart
 * from the partial line, which only this client writes.
 */
object TranscriptFormatter {
    const val PARTIAL_NOTE = "_Partial transcript: later messages are not included._"

    /** [maxChars] keeps the text within what a clipboard entry or share intent can carry. */
    fun format(title: String, quests: List<Quest>, partial: Boolean, maxChars: Int = 300_000): String {
        val heading = "# " + heading(title)
        val sections = quests.filter { it.settled }.flatMap { quest ->
            listOfNotNull(
                body(quest.prompt)?.let { "You:\n\n$it" },
                body(quest.shareableReply)?.let { "Assistant:\n\n$it" },
            )
        }
        val whole = (listOf(heading) + sections).joinToString(SEPARATOR)
        if (!partial && whole.length <= maxChars) return whole

        val kept = mutableListOf(heading, PARTIAL_NOTE)
        var length = heading.length + SEPARATOR.length + PARTIAL_NOTE.length
        for (section in sections) {
            length += SEPARATOR.length + section.length
            if (length > maxChars) break
            kept += section
        }
        return kept.joinToString(SEPARATOR)
    }

    internal fun heading(title: String): String =
        title.lines().map { it.trim() }.filter { it.isNotEmpty() }.joinToString(" ").ifEmpty { "Untitled" }

    private fun body(text: String?): String? =
        text?.takeIf { it.isNotBlank() }?.trimEnd()?.let(::closingOpenFence)

    /** A reply cut off inside a code fence would swallow every later section, so the fence is closed with its own marker. */
    internal fun closingOpenFence(text: String): String {
        var open: Pair<Char, Int>? = null
        for (line in text.split("\n")) {
            val indent = line.takeWhile { it == ' ' }.length
            if (indent > 3) continue
            val rest = line.substring(indent)
            val marker = rest.firstOrNull()?.takeIf { it == '`' || it == '~' } ?: continue
            val length = rest.takeWhile { it == marker }.length
            if (length < 3) continue
            val current = open
            if (current == null) {
                open = marker to length
            } else if (marker == current.first && length >= current.second && rest.substring(length).isBlank()) {
                open = null
            }
        }
        return open?.let { (marker, length) -> text + "\n" + marker.toString().repeat(length) } ?: text
    }

    private const val SEPARATOR = "\n\n"
}

internal data class CollectedPages<T>(val items: List<T>, val partial: Boolean)

/** Follows `nextCursor` for at most [maxPages] pages; [CollectedPages.partial] when a cursor was still left. */
internal suspend fun <T> collectPages(maxPages: Int, fetch: suspend (cursor: String?) -> Pair<List<T>, String?>): CollectedPages<T> {
    val items = mutableListOf<T>()
    var cursor: String? = null
    repeat(maxPages) {
        val (page, next) = fetch(cursor)
        items += page
        cursor = next ?: return CollectedPages(items, partial = false)
    }
    return CollectedPages(items, partial = true)
}
