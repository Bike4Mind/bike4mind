package com.bike4mind.kit.hostprotocol

import kotlinx.serialization.KSerializer
import kotlinx.serialization.SerializationException
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertIs
import kotlin.test.assertNotEquals
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * Decodes the synthetic host messages in [HostProtocolFixtures] (shared with the iOS client's suite) into the
 * generated types, and checks that what the phone sends encodes to the shape the host expects.
 */
class HostProtocolDecodeTest {
    private fun result(json: String): JsonElement = assertIs<HostMessage.Success>(HostMessage.decode(json)).result

    private fun <T> decoded(json: String, serializer: KSerializer<T>): T = HostPayload.decode(serializer, "test", result(json))

    private fun notification(json: String): HostNotificationEvent {
        val message = assertIs<HostMessage.Notification>(HostMessage.decode(json))
        return HostNotificationEvent.decode(message.method, message.params)
    }

    private fun obj(vararg pairs: Pair<String, JsonElement>) = JsonObject(mapOf(*pairs))

    private fun str(value: String) = JsonPrimitive(value)

    // Responses

    @Test
    fun initializeResponseDecodes() {
        val identity = decoded(HostProtocolFixtures.hostInitializeResponse, HostIdentity.serializer())
        assertEquals("host-test-1", identity.hostId)
        assertEquals(HostProtocolVersion(major = 1, minor = 6), identity.protocol)
        assertEquals(listOf("queue", "clientRequests", "turnCursor"), identity.capabilities)
        assertEquals("Test User", identity.account?.displayName)
        assertNull(identity.account?.email)
    }

    @Test
    fun olderHostAdvertisingFewerCapabilitiesDecodes() {
        val identity = decoded(HostProtocolFixtures.hostInitializeOlderHostResponse, HostIdentity.serializer())
        assertEquals(3, identity.protocol.minor)
        assertEquals(listOf("queue"), identity.capabilities)
        assertNull(identity.account)
        assertFalse(HostMethods.clientFocus.requirement!!.capability in identity.capabilities)
    }

    @Test
    fun methodRequirementsComeFromTheSchema() {
        assertNull(HostMethods.sessionGet.requirement)
        assertEquals(HostMethodRequirement(HostCapability.CLIENT_REQUESTS, 6), HostMethods.clientFocus.requirement)
    }

    @Test
    fun sessionListKeepsFieldsTheSchemaDoesNotList() {
        val list = decoded(HostProtocolFixtures.sessionListResponse, HostSessionListResult.serializer())
        assertEquals(listOf("session-1", "session-2"), list.sessions.map { it.id })
        assertEquals(str("Fix the build"), list.sessions[0].additionalFields["title"])
        assertEquals(JsonPrimitive(true), list.sessions[0].additionalFields["pinned"])
        assertEquals(str("/work/app"), list.sessions[0].additionalFields["folder"]!!.jsonObject["path"])
        assertTrue(list.sessions[1].additionalFields.isEmpty())
        assertNull(list.sessions[0].additionalFields["id"])
    }

    @Test
    fun openPayloadRoundTripsUnchanged() {
        val original = result(HostProtocolFixtures.sessionListResponse)
        val list = HostPayload.decode(HostSessionListResult.serializer(), "test", original)
        assertEquals(original, HostPayload.encode(HostSessionListResult.serializer(), list))
    }

    @Test
    fun sessionPageDecodesBothCursorStates() {
        val first = decoded(HostProtocolFixtures.sessionPageResponse, HostSessionPageResult.serializer())
        assertEquals("cursor-2", first.nextCursor)
        assertEquals(listOf("session-2"), first.related.map { it.id })
        assertEquals(2L, first.total)
        val last = decoded(HostProtocolFixtures.sessionPageLastResponse, HostSessionPageResult.serializer())
        assertNull(last.nextCursor)
        assertTrue(last.related.isEmpty())
    }

    @Test
    fun sessionGetDecodesCursorAndNotices() {
        val get = decoded(HostProtocolFixtures.sessionGetResponse, HostSessionGetResult.serializer())
        assertEquals("session-1", get.session?.id)
        assertEquals(HostEventCursor(epoch = "epoch-a", seq = 42), get.cursor)
        val notices = get.notices!!
        assertEquals(HostSessionNoticeKind.ContextSize, notices[0].kind)
        assertEquals(HostSessionNoticeKind("future-kind"), notices[1].kind)
        assertNotEquals(HostSessionNoticeKind.ContextSize, notices[1].kind)
    }

    @Test
    fun sessionGetForAMissingSession() {
        val get = decoded(HostProtocolFixtures.sessionGetMissingResponse, HostSessionGetResult.serializer())
        assertNull(get.session)
        assertNull(get.notices)
        assertEquals(42L, get.cursor.seq)
    }

    @Test
    fun remainingResponsesDecode() {
        assertEquals(
            "user-test-1",
            decoded(HostProtocolFixtures.hostAuthStatusResponse, HostAccountState.serializer()).account?.userId,
        )
        assertEquals(
            "epoch-a",
            decoded(HostProtocolFixtures.sessionSubscribeResponse, HostSessionSubscribeResult.serializer()).cursor.epoch,
        )
        val created = decoded(HostProtocolFixtures.sessionCreateResponse, HostOkResult.serializer())
        assertTrue(created.ok)
        assertEquals(str("session-9"), created.additionalFields["sessionId"])
        val statuses = decoded(HostProtocolFixtures.sessionStatusesResponse, HostSessionStatusesResult.serializer())
        assertEquals(listOf("running", "idle"), statuses.statuses.map { it.status })
        assertEquals(JsonPrimitive(1), statuses.statuses[0].additionalFields["pendingApprovals"])
        decoded(HostProtocolFixtures.emptyResponse, HostEmptyParams.serializer())
        assertEquals(
            "session-1",
            decoded(HostProtocolFixtures.taskDecisionListResponse, HostTaskDecisionList.serializer()).decisions[0].sessionId,
        )
        val queue = decoded(HostProtocolFixtures.queueListResponse, HostQueueListResult.serializer())
        assertEquals("queued-1", queue.queued[0].id)
        assertEquals("session-1", queue.queued[0].sessionId)
        val folders = decoded(HostProtocolFixtures.projectRecentResponse, HostProjectRecentResult.serializer())
        assertEquals(listOf("app", "site"), folders.folders.map { it.name })
        val defaults = decoded(HostProtocolFixtures.draftDefaultsResponse, HostDraftDefaultsResult.serializer()).defaults
        assertEquals("test-model", defaults.model)
        assertEquals("ask", defaults.approvalMode)
        assertEquals(str("high"), defaults.additionalFields["effort"])
    }

    // Failures

    @Test
    fun failuresDecodeWithTheirCodes() {
        val failure = assertIs<HostMessage.Failure>(HostMessage.decode(HostProtocolFixtures.snapshotRequiredFailure))
        assertEquals(HostRequestId.Numeric(15), failure.id)
        assertEquals(HostErrorCode.SNAPSHOT_REQUIRED, failure.error.code)
        assertEquals(str("session-1"), failure.error.data!!.jsonObject["sessionId"])
        val unavailable = assertIs<HostMessage.Failure>(HostMessage.decode(HostProtocolFixtures.capabilityUnavailableFailure))
        assertEquals(HostErrorCode.CAPABILITY_UNAVAILABLE, unavailable.error.code)
        assertNull(unavailable.error.data)
    }

    @Test
    fun failureForAnUnreadableRequestHasNoId() {
        val failure = assertIs<HostMessage.Failure>(HostMessage.decode(HostProtocolFixtures.unreadableRequestFailure))
        assertNull(failure.id)
        assertEquals(HostErrorCode.INVALID_REQUEST, failure.error.code)
    }

    @Test
    fun aWrongJsonRpcVersionIsRejected() {
        assertFailsWith<SerializationException> { HostMessage.decode(HostProtocolFixtures.wrongVersionMessage) }
    }

    @Test
    fun messagesThatAreNeitherRequestNorResponseAreRejected() {
        val malformed =
            listOf(
                """{"jsonrpc":"2.0","id":1}""",
                """{"jsonrpc":"2.0","id":1,"result":{},"error":{"code":1,"message":"x"}}""",
                """{"jsonrpc":"2.0","id":{},"method":"host/info"}""",
                "[]",
            )
        for (text in malformed) assertFailsWith<SerializationException>(text) { HostMessage.decode(text) }
    }

    @Test
    fun envelopeEdgeCases() {
        // A failure must carry its id key (null when unreadable).
        assertFailsWith<SerializationException> { HostMessage.decode("""{"jsonrpc":"2.0","error":{"code":-32600,"message":"x"}}""") }
        // Integral numbers written with a fraction part are still integers; real fractions are not.
        assertEquals(HostRequestId.Numeric(1), (HostMessage.decode("""{"jsonrpc":"2.0","id":1.0,"result":1}""") as HostMessage.Success).id)
        assertFailsWith<SerializationException> { HostMessage.decode("""{"jsonrpc":"2.0","id":1.5,"result":1}""") }
        val failure = HostMessage.decode("""{"jsonrpc":"2.0","id":1,"error":{"code":-32600.0,"message":"x"}}""") as HostMessage.Failure
        assertEquals(-32600, failure.error.code)
        // A null params reads as absent.
        assertEquals(HostMessage.Notification("a/b", null), HostMessage.decode("""{"jsonrpc":"2.0","method":"a/b","params":null}"""))
    }

    @Test
    fun aResultOfNullIsStillASuccess() {
        assertEquals(
            HostMessage.Success(HostRequestId.Numeric(2), JsonNull),
            HostMessage.decode("""{"jsonrpc":"2.0","id":2,"result":null}"""),
        )
    }

    // Notifications

    @Test
    fun sessionEventDecodes() {
        val event = assertIs<HostNotificationEvent.SessionEvent>(notification(HostProtocolFixtures.sessionEventNotification))
        assertEquals("session-1", event.params.sessionId)
        assertEquals(43L, event.params.seq)
        assertEquals("epoch-a", event.params.epoch)
        assertEquals("assistant-delta", event.params.event.type)
        assertEquals(str("Hello"), event.params.event.additionalFields["text"])
    }

    @Test
    fun everyOtherNotificationDecodesToItsCase() {
        val status =
            assertIs<HostNotificationEvent.SessionStatusChanged>(notification(HostProtocolFixtures.sessionStatusChangedNotification))
        assertEquals("awaiting-approval", status.params.event.status)
        assertEquals(str("pnpm test"), status.params.event.additionalFields["approval"]!!.jsonObject["summary"])

        val summary =
            assertIs<HostNotificationEvent.SessionSummaryChanged>(notification(HostProtocolFixtures.sessionSummaryChangedNotification))
        assertEquals("session-1", summary.params.summary.id)

        val queue =
            assertIs<HostNotificationEvent.SessionQueueChanged>(notification(HostProtocolFixtures.sessionQueueChangedNotification))
        assertEquals("session-1", queue.params.event.sessionId)
        assertEquals(1, queue.params.event.queued.size)

        val decisions =
            assertIs<HostNotificationEvent.SessionTaskDecisionsChanged>(
                notification(HostProtocolFixtures.sessionTaskDecisionsChangedNotification),
            )
        assertTrue(decisions.params.decisions.isEmpty())

        val state = assertIs<HostNotificationEvent.HostStateChanged>(notification(HostProtocolFixtures.hostStateChangedNotification))
        assertNull(state.params.account)

        val resync =
            assertIs<HostNotificationEvent.SessionResyncRequired>(notification(HostProtocolFixtures.sessionResyncRequiredNotification))
        assertEquals("session-1", resync.params.sessionId)
    }

    @Test
    fun aNotificationFromANewerHostIsKeptNotDropped() {
        val unknown = assertIs<HostNotificationEvent.Unknown>(notification(HostProtocolFixtures.laterNotification))
        assertEquals("later/thing", unknown.method)
        assertEquals(JsonArray(listOf(JsonPrimitive(1), JsonPrimitive(2), JsonPrimitive(3))), unknown.params!!.jsonObject["anything"])
    }

    @Test
    fun aKnownNotificationWithoutParamsFails() {
        val error = assertFailsWith<HostPayloadException> { HostNotificationEvent.decode("session/event", null) }
        assertTrue(error.missing)
        assertEquals("session/event", error.method)
    }

    @Test
    fun aKnownNotificationWithAWrongShapeFails() {
        val error =
            assertFailsWith<HostPayloadException> {
                HostNotificationEvent.decode("session/event", obj("sessionId" to JsonPrimitive(7)))
            }
        assertFalse(error.missing)
        assertEquals("session/event", error.method)
    }

    // Requests the host sends

    @Test
    fun aHostIssuedRequestKeepsItsPrefixedId() {
        val request = assertIs<HostMessage.Request>(HostMessage.decode(HostProtocolFixtures.hostIssuedRequest))
        assertEquals(HostRequestId.Text("h:7"), request.id)
        assertTrue(request.id.isHostIssued)
        assertFalse(HostRequestId.Numeric(7).isHostIssued)
        assertEquals("client/screen.list", request.method)
    }

    // Requests the phone sends

    private fun <P> assertEncodes(params: P, method: HostMethod<P, *>, id: Long, fixture: String) {
        val ours = HostMessage.Request(HostRequestId.Numeric(id), method.name, HostPayload.encode(method.paramsSerializer, params))
        assertEquals(HostMessage.decode(fixture), ours)
    }

    @Test
    fun approvalAnswerEncodesWithItsTag() {
        val params =
            HostRequestRespondParams.Approval(
                HostApprovalResponse(
                    requestId = "request-1",
                    answer = HostApprovalAnswer(decision = "approve", additionalFields = obj("note" to str("ok"))),
                ),
            )
        assertEncodes(params, HostMethods.requestRespond, 5, HostProtocolFixtures.requestRespondApprovalRequest)
    }

    @Test
    fun taskDecisionAnswerEncodesWithItsTag() {
        val params =
            HostRequestRespondParams.TaskDecision(
                HostTaskDecisionResponse(
                    sessionId = "session-1",
                    decisionId = "decision-1",
                    answer = HostTaskDecisionAnswer(status = "answered", additionalFields = obj("choice" to str("plan-b"))),
                ),
            )
        assertEncodes(params, HostMethods.requestRespond, 6, HostProtocolFixtures.requestRespondTaskDecisionRequest)
    }

    @Test
    fun respondParamsDecodeByTheirTag() {
        val request = assertIs<HostMessage.Request>(HostMessage.decode(HostProtocolFixtures.requestRespondApprovalRequest))
        val decoded = HostPayload.decode(HostRequestRespondParams.serializer(), "request/respond", request.params)
        assertEquals("request-1", assertIs<HostRequestRespondParams.Approval>(decoded).value.requestId)
        assertFailsWith<HostPayloadException> {
            HostPayload.decode(HostRequestRespondParams.serializer(), "request/respond", obj("kind" to str("later-kind")))
        }
    }

    @Test
    fun openAndClosedRequestsEncode() {
        assertEncodes(
            HostSessionCreateParams(additionalFields = obj("path" to str("/work/app"), "model" to str("test-model"))),
            HostMethods.sessionCreate,
            3,
            HostProtocolFixtures.sessionCreateRequest,
        )
        assertEncodes(
            HostTurnSendParams(sessionId = "session-1", text = "Run the tests", additionalFields = obj("queue" to JsonPrimitive(true))),
            HostMethods.turnSend,
            4,
            HostProtocolFixtures.turnSendRequest,
        )
        assertEncodes(
            HostSessionSubscribeParams(sessionId = "session-1", after = HostEventCursor("epoch-a", 42)),
            HostMethods.sessionSubscribe,
            7,
            HostProtocolFixtures.sessionSubscribeRequest,
        )
        assertEncodes(
            HostSessionPageParams(limit = 50, cursor = "cursor-2", query = "build"),
            HostMethods.sessionPage,
            8,
            HostProtocolFixtures.sessionPageRequest,
        )
    }

    @Test
    fun anOptionalFieldThatIsNotSetIsOmitted() {
        val encoded = HostPayload.encode(HostSessionPageParams.serializer(), HostSessionPageParams(limit = 10))
        assertEquals(obj("limit" to JsonPrimitive(10)), encoded)
    }

    @Test
    fun encodedMessageCarriesTheJsonRpcVersion() {
        val text = HostMessage.Request(HostRequestId.Numeric(1), "host/info").encode()
        val tree = HostJson.parseToJsonElement(text).jsonObject
        assertEquals("2.0", tree["jsonrpc"]!!.jsonPrimitive.content)
        assertEquals(setOf("jsonrpc", "id", "method"), tree.keys)
        assertEquals("host/info", tree["method"]!!.jsonPrimitive.content)
    }
}
