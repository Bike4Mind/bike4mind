package com.bike4mind.kit.sessions

import com.bike4mind.client.apis.AIApi
import com.bike4mind.client.apis.SessionsApi
import com.bike4mind.kit.networking.B4MTransport
import com.bike4mind.kit.networking.ClientIdentity
import com.bike4mind.kit.networking.ClientUpgradeSignal
import io.ktor.client.engine.mock.MockEngine
import io.ktor.client.engine.mock.respond
import io.ktor.http.HttpHeaders
import io.ktor.http.HttpStatusCode
import io.ktor.http.headersOf
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.test.runTest

class TranscriptExportTest {
    private fun quest(id: String, createdAt: String, status: String?) =
        """{"id":"$id","prompt":"p$id","reply":"r$id","createdAt":"$createdAt"${status?.let { ",\"status\":\"$it\"" } ?: ""}}"""

    private fun repository(pages: Map<String?, String>, seenCursors: MutableList<String?> = mutableListOf()): SessionsRepository {
        val engine = MockEngine { request ->
            val body = if (request.url.encodedPath.endsWith("/quests")) {
                val cursor = request.url.parameters["cursor"]
                seenCursors += cursor
                pages.getValue(cursor)
            } else {
                """{"id":"s1","name":"Road trip","userId":"u","firstCreated":"t","lastUpdated":"t"}"""
            }
            respond(body, HttpStatusCode.OK, headersOf(HttpHeaders.ContentType, "application/json"))
        }
        val transport = B4MTransport(ClientIdentity.android("1.0"), ClientUpgradeSignal(), tokens = null)
        return SessionsRepository(
            SessionsApi("http://test", engine) { transport.install(it) },
            AIApi("http://test", engine) { transport.install(it) },
        )
    }

    @Test
    fun followsEveryPageAndKeepsLegacyTurns() = runTest {
        val seen = mutableListOf<String?>()
        val repo = repository(
            mapOf(
                null to """{"data":[${quest("b", "2", "done")},${quest("a", "1", null)}],"next_cursor":"c1"}""",
                "c1" to """{"data":[${quest("c", "3", "stopped")}],"next_cursor":null}""",
            ),
            seen,
        )
        val export = repo.transcriptExport("s1")
        assertEquals("Road trip", export.title)
        assertFalse(export.partial)
        assertEquals(listOf(null, "c1"), seen)
        assertEquals(listOf("a", "b", "c"), export.quests.map { it.id })
        assertEquals(QuestStatus.LEGACY, export.quests[0].status)
        assertEquals("ra", export.quests[0].shareableReply)
    }

    @Test
    fun stopsAtThePageCapAndMarksPartial() = runTest {
        val repo = repository(
            mapOf(
                null to """{"data":[${quest("a", "1", "done")}],"next_cursor":"c1"}""",
                "c1" to """{"data":[${quest("b", "2", "done")}],"next_cursor":"c2"}""",
            ),
        )
        val export = repo.transcriptExport("s1", maxPages = 2)
        assertTrue(export.partial)
        assertEquals(listOf("a", "b"), export.quests.map { it.id })
    }

    private val sample = TranscriptExport("T", listOf(Quest("q", "s", "Hi", "Hello", QuestStatus.DONE, null, null)), partial = false)

    @Test
    fun theResultWaitsUntilConsumed() = runTest {
        val exporter = TranscriptExporter(this) { sample }
        exporter.export("s", share = true)
        testScheduler.advanceUntilIdle()
        val result = exporter.result.value
        assertEquals(TranscriptExporter.Result.Ready("# T\n\nYou:\n\nHi\n\nAssistant:\n\nHello", share = true), result)
        assertFalse(exporter.busy.value)
        exporter.consume(result!!)
        assertNull(exporter.result.value)
    }

    @Test
    fun aFailedLoadReportsFailed() = runTest {
        val exporter = TranscriptExporter(this) { error("offline") }
        exporter.export("s", share = false)
        testScheduler.advanceUntilIdle()
        assertEquals(TranscriptExporter.Result.Failed, exporter.result.value)
        assertFalse(exporter.busy.value)
    }

    @Test
    fun aSecondRequestWhileBusyIsIgnored() = runTest {
        val gate = CompletableDeferred<Unit>()
        var loads = 0
        val exporter = TranscriptExporter(this) { loads++; gate.await(); sample }
        exporter.export("s", share = false)
        testScheduler.advanceUntilIdle()
        assertTrue(exporter.busy.value)
        exporter.export("s", share = true)
        gate.complete(Unit)
        testScheduler.advanceUntilIdle()
        assertEquals(1, loads)
        assertEquals(false, (exporter.result.value as TranscriptExporter.Result.Ready).share)
    }
}
