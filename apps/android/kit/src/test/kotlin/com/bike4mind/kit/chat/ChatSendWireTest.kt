package com.bike4mind.kit.chat

import com.bike4mind.kit.auth.AuthApi
import com.bike4mind.kit.auth.AuthSession
import com.bike4mind.kit.auth.AuthorizationRequest
import com.bike4mind.kit.auth.OAuthConfiguration
import com.bike4mind.kit.auth.PendingRevocation
import com.bike4mind.kit.auth.TokenStore
import com.bike4mind.kit.auth.Tokens
import com.bike4mind.kit.environment.ServerEnvironment
import com.bike4mind.kit.networking.ApiException
import com.bike4mind.kit.networking.B4MTransport
import com.bike4mind.kit.networking.BearerTokens
import com.bike4mind.kit.networking.ClientIdentity
import com.bike4mind.kit.networking.ClientUpgradeSignal
import io.ktor.client.HttpClient
import io.ktor.client.engine.mock.MockEngine
import io.ktor.client.engine.mock.MockRequestHandleScope
import io.ktor.client.engine.mock.respond
import io.ktor.client.engine.mock.toByteArray
import io.ktor.client.request.HttpRequestData
import io.ktor.client.request.HttpResponseData
import io.ktor.http.HttpHeaders
import io.ktor.http.HttpStatusCode
import io.ktor.http.headersOf
import io.ktor.utils.io.ByteChannel
import io.ktor.utils.io.writeStringUtf8
import java.io.IOException
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertNotNull
import kotlin.test.assertTrue
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.test.runTest

class ChatSendWireTest {
    private val json = headersOf(HttpHeaders.ContentType, "application/json")
    private val sse = headersOf(HttpHeaders.ContentType, "text/event-stream")
    private val environment = ServerEnvironment.Custom("https://staging.example.test")

    private data class Seen(val method: String, val path: String, val body: String, val accept: String?)

    private val seen = mutableListOf<Seen>()
    private var configs = 0
    private var sessionAnswer: MockRequestHandleScope.() -> HttpResponseData = { respond("""{"id":"s9","name":"x"}""", HttpStatusCode.OK, json) }
    private var turnAnswer: MockRequestHandleScope.() -> HttpResponseData = { respond(turnEvent(), HttpStatusCode.OK, sse) }
    private var deleteAnswer: MockRequestHandleScope.() -> HttpResponseData = { respond("", HttpStatusCode.NoContent) }

    private fun turnEvent(questId: String = "q9", sessionId: String = "s9") =
        "event: turn\ndata: {\"type\":\"turn\",\"quest_id\":\"$questId\",\"session_id\":\"$sessionId\"}\n\n"

    private val engine = mockEngine { request ->
        record(request)
        when {
            request.url.encodedPath == "/api/v1/sessions" -> sessionAnswer()
            request.url.encodedPath == "/api/v1/turns" -> turnAnswer()
            else -> deleteAnswer()
        }
    }

    private suspend fun record(request: HttpRequestData) {
        seen += Seen(request.method.value, request.url.encodedPath, request.body.toByteArray().decodeToString(), request.headers[HttpHeaders.Accept])
    }

    private val defaultModel = DefaultChatModel()
    private val login = AuthSession.LoginIdentity()

    private fun mockEngine(handle: suspend MockRequestHandleScope.(HttpRequestData) -> HttpResponseData) = MockEngine { request ->
        if (request.url.encodedPath == "/api/v1/client-config") {
            configs++
            val personal = request.url.parameters["billing_scope"] == "personal"
            val available = if (personal) "model-1" else "org-fallback"
            respond(chatConfigJson("model-1", listOf(available)), HttpStatusCode.OK, json)
        } else {
            handle(request)
        }
    }

    // 2026-03-05T07:09:59Z
    private val clock = { 1_772_694_599_000L }

    private fun wire(http: HttpClient = HttpClient(engine)) = ChatSendWire(environment, http, defaultModel, login, clock)

    private fun paths() = seen.map { it.method + " " + it.path }

    @Test
    fun aNewConversationCreatesTheSessionThenPostsTheTurnAndNamesItInTheReceipt() = runTest {
        val receipt = wire().send("Hi", sessionId = null)

        assertEquals(listOf("POST /api/v1/sessions", "POST /api/v1/turns"), paths())
        assertEquals(
            """{"name":"New chat - 2026-03-05 07:09 UTC","autoNamePlaceholder":"New chat - 2026-03-05 07:09 UTC"}""",
            seen[0].body,
        )
        assertEquals(
            """{"session_id":"s9","message":"Hi","model":"model-1","organization_id":null,"composer":""" +
                """{"tools":[],"enableMementos":false,"enableAgents":false,"enableArtifacts":false}}""",
            seen[1].body,
        )
        assertEquals("text/event-stream", seen[1].accept)
        assertEquals(ChatReceipt.Accepted("q9", "s9"), receipt)
    }

    @Test
    fun filesAreListedTwiceWhenThereAreSomeAndNotAtAllOtherwise() = runTest {
        val wire = wire()

        wire.send("Hi", "s1", listOf("f1", "f2"))
        wire.send("Hi", "s1", emptyList())

        assertEquals(
            """{"session_id":"s1","message":"Hi","model":"model-1","organization_id":null,"message_file_ids":["f1","f2"],"composer":""" +
                """{"tools":[],"enableMementos":false,"enableAgents":false,"enableArtifacts":false,"messageOnlyFileIds":["f1","f2"]}}""",
            seen[0].body,
        )
        assertEquals(
            """{"session_id":"s1","message":"Hi","model":"model-1","organization_id":null,"composer":""" +
                """{"tools":[],"enableMementos":false,"enableAgents":false,"enableArtifacts":false}}""",
            seen[1].body,
        )
    }

    @Test
    fun anExistingSessionIsNotCreatedAgainAndTheReceiptFallsBackToIt() = runTest {
        turnAnswer = { respond("data: {\"type\":\"turn\",\"quest_id\":\"q2\"}\n", HttpStatusCode.OK, sse) }

        val receipt = wire().send("Hi", "s1")

        assertEquals(listOf("POST /api/v1/turns"), paths())
        assertEquals(ChatReceipt.Accepted("q2", "s1"), receipt)
    }

    @Test
    fun theCallbackRunsWithTheSessionBetweenTheCreateAndTheTurn() = runTest {
        val order = mutableListOf<String>()
        val recording = mockEngine { request ->
            order += request.url.encodedPath
            if (request.url.encodedPath.endsWith("sessions")) respond("""{"id":"s9"}""", HttpStatusCode.OK, json) else respond(turnEvent(), HttpStatusCode.OK, sse)
        }

        wire(HttpClient(recording)).send("Hi", null) { order += "callback:$it" }

        assertEquals(listOf("/api/v1/sessions", "callback:s9", "/api/v1/turns"), order)
    }

    @Test
    fun abandoningANewConversationAfterModelResolutionSkipsSessionCreation() = runTest {
        val abandoned = IllegalStateException("No longer queued")

        val failure = assertFailsWith<IllegalStateException> {
            wire().send("Hi", sessionId = null, beforeSessionRequest = {
                assertEquals(1, configs)
                throw abandoned
            })
        }

        assertEquals(abandoned, failure)
        assertTrue(seen.isEmpty())
    }

    @Test
    fun aFailedSessionCreateSendsNoTurnAndNoCallback() = runTest {
        sessionAnswer = { respond("", HttpStatusCode.Forbidden) }
        var called = false

        val error = assertFailsWith<ApiException> { wire().send("Hi", null) { called = true } }

        assertEquals(403, error.status)
        assertEquals(listOf("POST /api/v1/sessions"), paths())
        assertTrue(!called)
    }

    @Test
    fun aCreatedSessionWithoutAnIdFailsAsABadGateway() = runTest {
        sessionAnswer = { respond("""{"name":"x"}""", HttpStatusCode.OK, json) }

        assertEquals(502, assertFailsWith<ApiException> { wire().send("Hi", null) }.status)
        assertEquals(listOf("POST /api/v1/sessions"), paths())
    }

    @Test
    fun aRefusedTurnDeletesTheSessionThisSendCreatedAndSurfacesTheOriginalError() = runTest {
        turnAnswer = { respond("", HttpStatusCode.PaymentRequired) }

        val error = assertFailsWith<ApiException> { wire().send("Hi", null) }

        assertEquals(402, error.status)
        assertEquals(listOf("POST /api/v1/sessions", "POST /api/v1/turns", "DELETE /api/sessions/s9"), paths())
    }

    @Test
    fun aFailingDeleteDoesNotHideTheOriginalError() = runTest {
        turnAnswer = { respond("", HttpStatusCode.UnprocessableEntity) }
        deleteAnswer = { throw IOException("offline") }

        assertEquals(422, assertFailsWith<ApiException> { wire().send("Hi", null) }.status)
    }

    @Test
    fun aCancelledDeleteIsNotSwallowed() = runTest {
        turnAnswer = { respond("", HttpStatusCode.UnprocessableEntity) }
        deleteAnswer = { throw CancellationException("cancelled") }

        assertFailsWith<CancellationException> { wire().send("Hi", null) }
    }

    @Test
    fun aServerErrorOrALostConnectionKeepsTheSession() = runTest {
        turnAnswer = { respond("", HttpStatusCode.BadGateway) }
        assertEquals(502, assertFailsWith<ApiException> { wire().send("Hi", null) }.status)

        turnAnswer = { throw IOException("reset") }
        assertFailsWith<IOException> { wire().send("Hi", null) }

        assertTrue(paths().none { it.startsWith("DELETE") })
    }

    @Test
    fun aSessionTheCallerPassedInIsNeverDeleted() = runTest {
        turnAnswer = { respond("", HttpStatusCode.BadRequest) }

        assertEquals(400, assertFailsWith<ApiException> { wire().send("Hi", "s1") }.status)

        assertEquals(listOf("POST /api/v1/turns"), paths())
    }

    @Test
    fun anErrorEventAndAnEarlyEndAreBadGateways() = runTest {
        turnAnswer = { respond("data: {\"type\":\"error\",\"message\":\"boom\"}\n\ndata: {\"type\":\"turn\",\"quest_id\":\"q\"}\n", HttpStatusCode.OK, sse) }
        assertEquals(502, assertFailsWith<ApiException> { wire().send("Hi", "s1") }.status)

        turnAnswer = { respond(": keepalive\n\ndata: [DONE]\n\ndata: {oops\n", HttpStatusCode.OK, sse) }
        assertEquals(502, assertFailsWith<ApiException> { wire().send("Hi", "s1") }.status)

        turnAnswer = { respond("", HttpStatusCode.OK, sse) }
        assertEquals(502, assertFailsWith<ApiException> { wire().send("Hi", "s1") }.status)
    }

    @Test
    fun otherEventsCommentsAndMalformedDataAreIgnoredUntilTheTurn() = runTest {
        turnAnswer = {
            respond(
                ": hello\n\nevent: progress\ndata: {\"type\":\"progress\"}\n\ndata: not json\n\ndata: [DONE]\n\ndata:{\"type\":\"turn\",\"quest_id\":\"q3\",\"session_id\":\"s2\"}\n",
                HttpStatusCode.OK,
                sse,
            )
        }

        assertEquals(ChatReceipt.Accepted("q3", "s2"), wire().send("Hi", "s1"))
    }

    @Test
    fun sendReturnsAtTheTurnEventWhileTheStreamIsStillOpen() = runTest {
        val body = ByteChannel()
        body.writeStringUtf8(turnEvent("q5", "s5"))
        body.flush()
        turnAnswer = { respond(body, HttpStatusCode.OK, sse) }

        val receipt = wire().send("Hi", "s5")

        assertEquals(ChatReceipt.Accepted("q5", "s5"), receipt)
    }

    @Test
    fun a400InvalidatesTheModelChoice() = runTest {
        val wire = wire()
        wire.send("Hi", "s1")
        wire.send("Hi", "s1")
        assertEquals(1, configs)

        turnAnswer = { respond("", HttpStatusCode.BadRequest) }
        assertFailsWith<ApiException> { wire.send("Hi", "s1") }
        turnAnswer = { respond(turnEvent(), HttpStatusCode.OK, sse) }
        wire.send("Hi", "s1")

        assertEquals(2, configs)
    }

    @Test
    fun anotherClientErrorKeepsTheModelChoice() = runTest {
        val wire = wire()
        wire.send("Hi", "s1")
        turnAnswer = { respond("", HttpStatusCode.PaymentRequired) }
        assertFailsWith<ApiException> { wire.send("Hi", "s1") }

        assertEquals(1, configs)
    }

    @Test
    fun anExpiredTokenIsRefreshedAndTheTurnRetriedThroughTheTransport() = runTest {
        val tokens = RotatingTokens()
        val authorizations = mutableListOf<String?>()
        val engine = mockEngine { request ->
            authorizations += request.headers[HttpHeaders.Authorization]
            if (request.headers[HttpHeaders.Authorization] == "Bearer old") respond("", HttpStatusCode.Unauthorized) else respond(turnEvent(), HttpStatusCode.OK, sse)
        }
        val http = HttpClient(engine) { B4MTransport(ClientIdentity.android("1.4"), ClientUpgradeSignal(), tokens).install(this) }

        val receipt = wire(http).send("Hi", "s9")

        assertEquals(listOf<String?>("Bearer old", "Bearer new"), authorizations)
        assertEquals(ChatReceipt.Accepted("q9", "s9"), receipt)
    }

    @Test
    fun anAccountSwitchAfterSessionCreationPreventsTheTurnFromBeingPosted() = runTest {
        val authEngine = MockEngine { request ->
            assertEquals("/api/oauth/token", request.url.encodedPath)
            respond("""{"access_token":"next","refresh_token":"new-refresh"}""", HttpStatusCode.OK, json)
        }
        val store = object : TokenStore {
            private var credentials: Tokens? = Tokens("starting", "refresh")
            override suspend fun load() = credentials
            override suspend fun save(tokens: Tokens) { credentials = tokens }
            override suspend fun clear() { credentials = null }
            override suspend fun loadPendingRevocations(): List<PendingRevocation> = emptyList()
            override suspend fun savePendingRevocations(revocations: List<PendingRevocation>) = Unit
        }
        val session = AuthSession(AuthApi(environment, HttpClient(authEngine)), store).apply { restore() }
        val captured = assertNotNull(session.captureLogin())
        val authorizations = mutableListOf<String?>()
        val engine = MockEngine { request ->
            authorizations += request.headers[HttpHeaders.Authorization]
            when (request.url.encodedPath) {
                "/api/v1/client-config" -> respond(chatConfigJson("model-1", listOf("model-1")), HttpStatusCode.OK, json)
                "/api/v1/sessions" -> {
                    val authorization = AuthorizationRequest(environment, OAuthConfiguration.nonProduction, verifier = "v", state = "s")
                    session.complete("new-login", authorization, deviceName = null)
                    respond("""{"id":"s9"}""", HttpStatusCode.OK, json)
                }
                else -> error("A stale send must never reach " + request.url.encodedPath)
            }
        }
        val http = HttpClient(engine) { B4MTransport(ClientIdentity.android("1.4"), ClientUpgradeSignal(), captured).install(this) }
        try {
            val wire = ChatSendWire(environment, http, DefaultChatModel(), captured.identity, clock)
            assertEquals(401, assertFailsWith<ApiException> { wire.send("Old draft", null) }.status)
            assertEquals(listOf<String?>("Bearer starting", "Bearer starting"), authorizations)
            assertEquals("next", session.accessToken())
        } finally {
            http.close()
        }
    }

    private class RotatingTokens : BearerTokens {
        private var current = "old"

        override fun accessToken(): String = current

        override suspend fun refreshAfterUnauthorized(rejectedAccessToken: String?): String {
            current = "new"
            return current
        }
    }
}
