package com.bike4mind.kit.lakes

import com.bike4mind.kit.environment.ServerEnvironment
import com.bike4mind.kit.networking.ApiException
import io.ktor.client.HttpClient
import io.ktor.client.engine.mock.MockEngine
import io.ktor.client.engine.mock.respond
import io.ktor.client.request.HttpRequestData
import io.ktor.http.HttpStatusCode
import java.io.IOException
import java.time.Instant
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertIs
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.test.runTest

class LakesWireTest {
    private val environment = ServerEnvironment.Custom("https://staging.example.test")

    private fun wire(reply: (HttpRequestData) -> Pair<HttpStatusCode, String>) =
        LakesWire(
            environment,
            HttpClient(
                MockEngine { request ->
                    val (status, body) = reply(request)
                    respond(body, status)
                },
            ),
        )

    private fun wire(body: String, status: HttpStatusCode = HttpStatusCode.OK, onRequest: (HttpRequestData) -> Unit = {}) =
        wire { onRequest(it); status to body }

    @Test
    fun listsEveryLakePageSendingTheCursorVerbatimUntilItIsNull() = runTest {
        val cursors = mutableListOf<String?>()
        val lakes = wire { request ->
            assertEquals("/api/v1/data-lakes", request.url.encodedPath)
            assertEquals("100", request.url.parameters["limit"])
            val cursor = request.url.parameters["cursor"]
            cursors += cursor
            HttpStatusCode.OK to when (cursor) {
                null -> lakePage("l1", next = "c+/=2")
                "c+/=2" -> lakePage("l2", next = "c3")
                "c3" -> lakePage("l3", next = null)
                else -> error("unexpected cursor $cursor")
            }
        }.listLakes()

        assertEquals(listOf(null, "c+/=2", "c3"), cursors)
        assertEquals(listOf("l1", "l2", "l3"), lakes.map { it.id })
    }

    @Test
    fun aRepeatedCursorStopsTheLoop() = runTest {
        var calls = 0
        val lakes = wire { calls++; HttpStatusCode.OK to lakePage("l$calls", next = "same") }.listLakes()

        assertEquals(2, calls, "the second sight of a cursor ends the listing")
        assertEquals(listOf("l1", "l2"), lakes.map { it.id })
    }

    @Test
    fun aServerThatNeverEndsIsCappedAtFiftyPages() = runTest {
        var calls = 0
        wire { calls++; HttpStatusCode.OK to lakePage("l$calls", next = "c$calls") }.listLakes()
        assertEquals(50, calls)
    }

    @Test
    fun mapsEveryLakeFieldAndToleratesAnEmptyList() = runTest {
        val lake = wire(LAKE).getLake("l1")
        assertEquals(Lake("l1", "Research", builtIn = true, fileCount = 3, totalSizeBytes = 2048, isPublic = false, canManage = false), lake)
        assertEquals(emptyList(), wire("""{"data":[],"next_cursor":null}""").listLakes())
    }

    @Test
    fun aFilePageDecodesTheCursorAndMissingOptionalFields() = runTest {
        var request: HttpRequestData? = null
        val page = wire(FILE_PAGE) { request = it }.listFiles("l1", cursor = "abc")

        assertEquals("/api/v1/data-lakes/l1/files", request!!.url.encodedPath)
        assertEquals("abc", request!!.url.parameters["cursor"])
        assertEquals("50", request!!.url.parameters["limit"])
        assertEquals("next-2", page.nextCursor)
        val (full, sparse) = page.items
        assertEquals(LakeFile("f1", "notes.md", "text/markdown", 1200, "clean", "ready", Instant.parse("2026-09-29T12:00:00.000Z")), full)
        assertEquals(LakeFile("f2", "", "", 0, null, null, null), sparse)
    }

    @Test
    fun aDownloadCarriesItsUrlAndExpiry() = runTest {
        var path: String? = null
        val download = wire(DOWNLOAD) { path = it.url.encodedPath }.download("l1", "f1")

        assertEquals("/api/v1/data-lakes/l1/files/f1/download", path)
        assertEquals("https://cdn.example.test/key?Signature=abc", download.url)
        assertEquals(Instant.parse("2026-09-30T12:00:00.000Z"), download.expiresAt)
        assertEquals("reference.png", download.file.fileName)
    }

    @Test
    fun aDownloadStillBeingCheckedHasNoUrl() = runTest {
        val download = wire(DOWNLOAD_PENDING).download("l1", "f1")
        assertNull(download.url)
        assertNull(download.expiresAt)
    }

    @Test
    fun anIdThatIsNotPlainNeverReachesTheUrl() = runTest {
        var called = false
        val wire = wire(LAKE) { called = true }
        assertEquals(404, assertFailsWith<ApiException> { wire.getLake("../admin") }.status)
        assertEquals(404, assertFailsWith<ApiException> { wire.listFiles("l 1", null) }.status)
        assertEquals(404, assertFailsWith<ApiException> { wire.download("l1", "f1/../x") }.status)
        assertEquals(false, called)
    }

    @Test
    fun failuresMapToTheErrorsTheScreensWord() = runTest {
        suspend fun errorFor(status: HttpStatusCode) =
            LakeError.from(assertFailsWith<ApiException> { wire("""{"error":"x"}""", status).getLake("l1") })

        assertEquals(LakeError.NotFound, errorFor(HttpStatusCode.NotFound))
        assertEquals(LakeError.RateLimited, errorFor(HttpStatusCode.TooManyRequests))
        assertEquals(LakeError.Server(503), errorFor(HttpStatusCode.ServiceUnavailable))
        assertEquals(LakeError.Offline, LakeError.from(IOException("down")))

        val unreadable = assertFailsWith<Exception> { wire("not json").getLake("l1") }
        assertIs<LakeError.Unreadable>(LakeError.from(unreadable))
        assertTrue(!LakeError.Unreadable.isRetryable && LakeError.Offline.isRetryable)
    }

    private fun lakePage(id: String, next: String?) =
        """{"data":[{"id":"$id","name":"Lake $id"}],"next_cursor":${next?.let { "\"$it\"" } ?: "null"}}"""

    private companion object {
        // Shaped like the dataLakes.contract.ts and files.contract.ts examples, plus fields this build ignores.
        const val LAKE = """{"id":"l1","name":"Research","slug":"research","datalake_tag":"research","description":null,
            "organization_id":null,"is_public":false,"built_in":true,"can_manage":false,"status":"active","file_count":3,
            "total_size_bytes":2048,"last_sync_at":null,"created_at":"2026-09-29T12:00:00.000Z","updated_at":null}"""

        const val FILE_PAGE = """{"data":[
            {"id":"f1","file_name":"notes.md","mime_type":"text/markdown","file_size":1200,"moderation_status":"clean",
             "ingestion_status":"ready","created_at":"2026-09-29T12:00:00.000Z","tags":[]},
            {"id":"f2"}
            ],"next_cursor":"next-2"}"""

        const val DOWNLOAD = """{"id":"f1","file_name":"reference.png","mime_type":"image/png","file_size":482133,
            "moderation_status":"clean","download_url":"https://cdn.example.test/key?Signature=abc",
            "download_url_expires_at":"2026-09-30T12:00:00.000Z","created_at":"2026-09-29T12:00:00.000Z"}"""

        const val DOWNLOAD_PENDING = """{"id":"f1","file_name":"reference.png","mime_type":"image/png","file_size":482133,
            "moderation_status":"pending","download_url":null,"created_at":"2026-09-29T12:00:00.000Z"}"""
    }
}
