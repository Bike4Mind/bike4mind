package com.bike4mind.kit.voice

import kotlin.test.Test
import kotlin.test.assertEquals

class SpeechEchoFilterTest {
    private data class Case(
        val label: String,
        val heard: String,
        val expected: String,
        val spoken: List<String> = SPOKEN,
    )

    // Every case the matcher has had to get right lives in one table, so a rule change cannot fix one by breaking another.
    private val cases: List<Case> = listOf(
        Case("exact echo", "the capital of France is Paris", ""),
        Case("exact echo into the next chunk", "The capital of France is Paris it has been", ""),
        Case("user after echo", "the capital of France is Paris what about Rome", "what about Rome"),
        Case("misheard and dropped word", "the capitol of France Paris", ""),
        Case(
            "misheard word mid-echo, then user",
            "the capital of France is Paris it has bean the capital wait stop",
            "wait stop",
        ),
        Case("misheard word before the reply's last word", "the capital of France is Paris it has bean time", ""),
        Case(
            "two misheard in a row",
            "the capital of France is Paris it hat bean the capital for a very long time",
            "",
        ),
        Case(
            "two misheard in a row, then user",
            "the capital of France is Paris it hat bean the capital for a very long time hold on",
            "hold on",
        ),
        Case(
            "two misheard early, then user",
            "the capitol of Frank us Paris it has been the capital for a very long time hold on",
            "hold on",
        ),
        Case("recognizer starts mid-reply", "been the capital for a very long time hold on", "hold on"),
        Case("stray leading word", "um the capital of France is Paris", ""),
        Case("misheard leading word", "a capital of France is Paris what about Rome", "what about Rome"),
        Case(
            "two stray leading words",
            "so so the capital of France is Paris",
            "so so the capital of France is Paris",
        ),
        Case("stray word then one echo word", "wait Paris", "wait Paris"),
        Case("stray word then last reply word", "so time what about Rome", "so time what about Rome"),
        Case("reply's last word alone", "time what about Rome", "what about Rome"),
        Case(
            "one-chunk reply's last word alone",
            "Paris what about Rome",
            "what about Rome",
            listOf("The capital of France is Paris."),
        ),
        Case("not the reply", "wait stop that", "wait stop that"),
        Case("not the reply, shares a word", "the weather today", "the weather today"),
        Case(
            "user repeats reply words after a break",
            "the capital of France is Paris what about the capital of Italy",
            "what about the capital of Italy",
        ),
        Case("early reply word then user", "Paris what about it", "Paris what about it"),
        Case("question reusing reply words", "what is the capital of Italy", "what is the capital of Italy"),
        Case(
            "question reusing a chunk already passed",
            "the capital of Italy",
            "the capital of Italy",
            ART_REPLY,
        ),
        Case("question reusing the chunk now playing", "the capital of Italy", "Italy", listOf(ART_REPLY[0])),
        Case(
            "user question right after an echo, reusing reply words",
            "the capital of France what is the capital of Spain",
            "what is the capital of Spain",
        ),
        Case(
            "one-word interjection, then a phrase from later in the reply",
            "the capital of France is Paris and the capital of Spain",
            "and the capital of Spain",
        ),
        Case(
            "two reply words merged into one misheard word",
            "the capital of Frans Paris and the capital of Italy is Rome what about Spain",
            "what about Spain",
            listOf("The capital of France is Paris, and the capital of Italy is Rome."),
        ),
        Case("merged and misheard words before the last word", "the capital for avery lung time", ""),
        Case(
            "user word equal to the reply's last word",
            "sure I can tell you more stop it now",
            "stop it now",
            listOf("Sure.", "I can tell you more about it."),
        ),
        Case("empty transcript", "", ""),
        Case("nothing spoken", "hello there", "hello there", emptyList()),
        Case("blank chunks", "hello there", "hello there", listOf("", "  ")),
    )

    @Test
    fun everyCase() {
        for (item in cases) {
            assertEquals(
                item.expected,
                SpeechEchoFilter.residual(item.heard, item.spoken, gapTolerance = 2),
                item.label,
            )
        }
    }

    // Systematic variants of the full two-chunk reply, each expectation taken from the contract on `SpeechEchoFilter`.
    private fun generatedCases(): List<Case> {
        val reply = "The capital of France is Paris it has been the capital for a very long time".split(" ")
        val last = reply.size - 1

        fun text(words: List<String>) = words.joinToString(" ")

        fun replaced(from: Int, count: Int, with: List<String>) =
            reply.subList(0, from) + with + reply.subList(from + count, reply.size)

        val cases = mutableListOf<Case>()
        for (index in reply.indices) {
            val misheard = replaced(index, 1, listOf("zzz"))
            cases.add(Case("misheard word $index", text(misheard), if (index == last) "zzz" else ""))
            cases.add(
                Case(
                    "misheard word $index, then user",
                    text(misheard + listOf("hold", "on")),
                    if (index == last) {
                        "zzz hold on"
                    } else if (index == last - 1) {
                        "zzz time hold on"
                    } else {
                        "hold on"
                    },
                ),
            )
            cases.add(
                Case(
                    "dropped word $index, then user",
                    text(replaced(index, 1, emptyList()) + listOf("hold", "on")),
                    "hold on",
                ),
            )
        }
        for (index in 1 until last) {
            val misheard = replaced(index, 2, listOf("zzz", "yyy"))
            val trailing = index == last - 1
            cases.add(Case("two misheard at $index", text(misheard), if (trailing) "zzz yyy" else ""))
            cases.add(
                Case(
                    "two misheard at $index, then user",
                    text(misheard + listOf("hold", "on")),
                    if (trailing) {
                        "zzz yyy hold on"
                    } else if (index == last - 2) {
                        "zzz yyy time hold on"
                    } else {
                        "hold on"
                    },
                ),
            )
        }
        for (index in 0 until last) {
            cases.add(
                Case(
                    "merged words at $index, then user",
                    text(replaced(index, 2, listOf("zzz")) + listOf("hold", "on")),
                    if (index == last - 1) {
                        "zzz hold on"
                    } else if (index == last - 2) {
                        "zzz time hold on"
                    } else {
                        "hold on"
                    },
                ),
            )
        }
        for (offset in 0 until last - 1) {
            val rest = reply.subList(offset, reply.size) + listOf("hold", "on")
            cases.add(Case("starts at $offset, then user", text(rest), "hold on"))
            cases.add(Case("stray word, starts at $offset, then user", text(listOf("um") + rest), "hold on"))
        }
        // The user repeats a reply phrase after one or two words of their own, from every place it could start except
        // right where the echo would have continued, which the contract accepts as echo.
        val echo = reply.subList(0, 6)
        for ((lead, continuation) in listOf(listOf("and") to 6..8, listOf("what", "about") to 7..8)) {
            for (offset in 0 until reply.size - 2) {
                if (offset in continuation) continue
                val user = lead + reply.subList(offset, offset + 3)
                cases.add(Case("${text(lead)} + reply phrase at $offset", text(echo + user), text(user)))
            }
        }
        for (word in listOf("stop", "wait", "no")) {
            cases.add(Case("one-word barge-in $word", word, word))
            cases.add(Case("$word after the echo", text(reply + word), word))
        }
        return cases
    }

    @Test
    fun generatedVariants() {
        for (item in generatedCases()) {
            assertEquals(
                item.expected,
                SpeechEchoFilter.residual(item.heard, item.spoken, gapTolerance = 2),
                item.label,
            )
        }
    }

    private companion object {
        val SPOKEN = listOf("The capital of France is Paris.", "It has been the capital for a very long time.")
        val ART_REPLY = listOf("The capital of France is Paris.", "It is known for art and food.")
    }
}
