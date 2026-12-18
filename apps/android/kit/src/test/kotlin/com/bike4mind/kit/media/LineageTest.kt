package com.bike4mind.kit.media

import com.bike4mind.kit.environment.ServerEnvironment
import com.bike4mind.kit.networking.ApiException
import io.ktor.client.HttpClient
import io.ktor.client.engine.mock.MockEngine
import io.ktor.client.engine.mock.respond
import io.ktor.http.HttpStatusCode
import io.ktor.http.Url
import java.io.IOException
import java.time.Instant
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest

class LineageTest {
    private val environment = ServerEnvironment.Custom("https://staging.example.test")

    private fun wire(status: HttpStatusCode = HttpStatusCode.OK, body: String = TRAIL, onRequest: (Url) -> Unit = {}) =
        MediaWire(
            environment,
            HttpClient(MockEngine { request -> onRequest(request.url); respond(body, status) }),
        )

    @Test
    fun readsTheTrailFromThePublicRoute() = runTest {
        var url: Url? = null
        val lineage = wire { url = it }.lineage("vid1")

        assertEquals("/api/v1/files/vid1/lineage", url!!.encodedPath)
        assertEquals("vid1", lineage.fileId)
        assertEquals(listOf("vid1", "img1", "hidden"), lineage.ancestors.map { it.id })
        assertEquals(listOf("vid2"), lineage.children.map { it.id })
        val image = lineage.ancestors[1]
        assertEquals(MediaKind.IMAGE, image.kind)
        assertEquals("fox.png", image.fileName)
        assertEquals("https://cdn.example.test/fox.png?sig=1", image.url)
        assertEquals(Instant.parse("2026-09-29T11:00:00Z"), image.createdAt)
        assertNull(lineage.ancestors[0].prompt, "an empty prompt reads as unknown")
    }

    @Test
    fun madeFromFollowsTheEdgesIntoTheOpenFile() = runTest {
        val lineage = wire().lineage("vid1")

        assertEquals(
            listOf("img1" to LineageRole.FIRST_FRAME, "hidden" to LineageRole.OTHER),
            lineage.madeFrom.map { it.node.id to it.role },
        )
        assertEquals(listOf("vid2" to LineageRole.EXTEND_OF), lineage.madeInto.map { it.node.id to it.role })
        assertTrue(!lineage.isEmpty)
    }

    @Test
    fun madeIntoHasOneLinkPerEdgeLikeMadeFrom() {
        val open = LineageNode("img1", kind = MediaKind.IMAGE)
        val child = LineageNode("vid1", kind = MediaKind.VIDEO)
        val bare = LineageNode("vid2", kind = MediaKind.VIDEO)
        val lineage = FileLineage(
            fileId = "img1",
            ancestors = listOf(open),
            children = listOf(child, bare),
            edges = listOf(
                LineageEdge("img1", "vid1", LineageRole.FIRST_FRAME),
                LineageEdge("img1", "vid1", LineageRole.LAST_FRAME),
            ),
        )

        assertEquals(
            listOf("vid1" to LineageRole.FIRST_FRAME, "vid1" to LineageRole.LAST_FRAME, "vid2" to LineageRole.OTHER),
            lineage.madeInto.map { it.node.id to it.role },
        )
    }

    @Test
    fun anUnknownRoleOrAMissingOneIsOther() {
        assertEquals(LineageRole.OTHER, LineageRole.fromWire("future_role"))
        assertEquals(LineageRole.OTHER, LineageRole.fromWire(null))
        assertEquals(LineageRole.SCENE_COVER, LineageRole.fromWire("scene_cover"))
    }

    @Test
    fun aRedactedOrNonMediaNodeCannotBeOpened() = runTest {
        val lineage = wire().lineage("vid1")
        val hidden = lineage.ancestors.first { it.id == "hidden" }

        assertTrue(hidden.redacted)
        assertNull(hidden.mediaItem)
        assertNull(LineageNode("doc", kind = null, mimeType = "application/pdf").mediaItem)
        assertEquals(MediaKind.IMAGE, lineage.ancestors[1].mediaItem?.kind)
    }

    @Test
    fun aFileWithNoTrailIsEmpty() {
        val solo = FileLineage("a", listOf(LineageNode("a", kind = MediaKind.IMAGE)), emptyList(), emptyList())
        assertTrue(solo.isEmpty)
    }

    @Test
    fun aMalformedIdNeverReachesTheServer() = runTest {
        var called = false
        assertFailsWith<ApiException> { wire { called = true }.lineage("../x") }
        assertTrue(!called)
    }

    @Test
    fun aFailedLoadLeavesTheChipsOut() = runTest {
        val api = FakeMediaApi().apply { failure = IOException("offline") }
        val controller = lineage(api)
        controller.load()
        runCurrent()
        assertEquals(LineageState.Failed, controller.state.value)
    }

    @Test
    fun aLoadedTrailIsShownAndLoadsOnce() = runTest {
        val trail = FileLineage("a", emptyList(), emptyList(), emptyList())
        val api = FakeMediaApi().apply { lineages["a"] = trail }
        val controller = lineage(api)
        controller.load()
        controller.load()
        runCurrent()
        assertEquals(LineageState.Loaded(trail), controller.state.value)
        assertEquals(listOf("a"), api.lineageCalls)
    }

    private fun TestScope.lineage(api: FakeMediaApi) = LineageController("a", api, backgroundScope)

    private companion object {
        const val TRAIL = """{
          "file_id": "vid1",
          "ancestors": [
            {"file_id":"vid1","depth":0,"redacted":false,"file_name":"fox.mp4","mime_type":"video/mp4","generator":"video","prompt":""},
            {"file_id":"img1","depth":1,"redacted":false,"file_name":"fox.png","mime_type":"image/png","generator":"image",
             "download_url":"https://cdn.example.test/fox.png?sig=1","created_at":"2026-09-29T11:00:00Z","request":{"size":"1024x1024"}},
            {"file_id":"hidden","depth":1,"redacted":true}
          ],
          "children": [
            {"file_id":"vid2","depth":-1,"redacted":false,"file_name":"fox-longer.mp4","mime_type":"video/mp4"}
          ],
          "edges": [
            {"parent_id":"img1","child_id":"vid1","role":"first_frame"},
            {"parent_id":"hidden","child_id":"vid1","role":"brand_new_role"},
            {"parent_id":"vid1","child_id":"vid2","role":"extend_of"},
            {"parent_id":"img0","child_id":"img1","role":"variation_of"}
          ],
          "truncated": false
        }"""
    }
}
