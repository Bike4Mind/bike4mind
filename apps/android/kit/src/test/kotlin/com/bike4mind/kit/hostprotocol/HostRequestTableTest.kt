package com.bike4mind.kit.hostprotocol

import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.async
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertIs
import kotlin.test.assertNull
import kotlin.test.assertTrue

@OptIn(ExperimentalCoroutinesApi::class)
class HostRequestTableTest {
    private class Wire {
        val sent = mutableListOf<HostMessage.Request>()

        fun write(request: HostMessage.Request) {
            sent += request
        }
    }

    @Test
    fun aResponseSettlesItsRequestById() =
        runTest {
            val table = HostRequestTable()
            val wire = Wire()
            val result = async { table.send("host/info", write = wire::write) }
            runCurrent()
            assertEquals(1, wire.sent.size)
            assertEquals(HostRequestId.Numeric(1), wire.sent[0].id)
            assertEquals("host/info", wire.sent[0].method)
            val answer = JsonObject(mapOf("ok" to JsonPrimitive(true)))
            assertTrue(table.receive(HostMessage.Success(wire.sent[0].id, answer)))
            assertEquals(answer, result.await())
            assertEquals(0, table.pendingCount)
        }

    @Test
    fun theCallOrderIsTheWireOrder() =
        runTest {
            val table = HostRequestTable()
            val wire = Wire()
            val first = async { runCatching { table.send("first", write = wire::write) } }
            val second = async { runCatching { table.send("second", write = wire::write) } }
            runCurrent()
            assertEquals(listOf("first", "second"), wire.sent.map { it.method })
            assertEquals(listOf<HostRequestId>(HostRequestId.Numeric(1), HostRequestId.Numeric(2)), wire.sent.map { it.id })
            table.failAll()
            assertIs<HostRequestException.Closed>(first.await().exceptionOrNull())
            assertIs<HostRequestException.Closed>(second.await().exceptionOrNull())
        }

    @Test
    fun aFailureResponseThrowsTheHostError() =
        runTest {
            val table = HostRequestTable()
            val wire = Wire()
            val call = async { runCatching { table.send("session/get", write = wire::write) } }
            runCurrent()
            val error = HostError(HostErrorCode.SESSION_NOT_FOUND, "gone")
            assertTrue(table.receive(HostMessage.Failure(HostRequestId.Numeric(1), error)))
            val thrown = assertIs<HostRequestException.Host>(call.await().exceptionOrNull())
            assertEquals(error, thrown.error)
        }

    @Test
    fun aRequestThatIsNotAnsweredTimesOutAndALateAnswerIsIgnored() =
        runTest {
            val table = HostRequestTable()
            val wire = Wire()
            val call = async { runCatching { table.send("slow", timeoutMs = 30, write = wire::write) } }
            runCurrent()
            advanceTimeBy(31)
            val thrown = assertIs<HostRequestException.TimedOut>(call.await().exceptionOrNull())
            assertEquals("slow", thrown.method)
            assertEquals(0, table.pendingCount)
            assertFalse(table.receive(HostMessage.Success(HostRequestId.Numeric(1), JsonNull)))
        }

    @Test
    fun aCloseFailsEveryWaitingRequest() =
        runTest {
            val table = HostRequestTable()
            val wire = Wire()
            val one = async { runCatching { table.send("a", write = wire::write) } }
            val two = async { runCatching { table.send("b", write = wire::write) } }
            runCurrent()
            table.failAll()
            assertEquals("a", assertIs<HostRequestException.Closed>(one.await().exceptionOrNull()).method)
            assertEquals("b", assertIs<HostRequestException.Closed>(two.await().exceptionOrNull()).method)
            assertEquals(0, table.pendingCount)
        }

    @Test
    fun aFailedWriteFailsOnlyThatRequestAndLeavesNothingBehind() =
        runTest {
            val table = HostRequestTable()
            val thrown =
                runCatching { table.send("x", write = { throw IllegalStateException("transport closed") }) }.exceptionOrNull()
            assertEquals("transport closed", assertIs<IllegalStateException>(thrown).message)
            assertEquals(0, table.pendingCount)
        }

    @Test
    fun cancellingTheCallerReleasesTheEntry() =
        runTest {
            val table = HostRequestTable()
            val wire = Wire()
            val started = CompletableDeferred<Unit>()
            val call = launch {
                started.complete(Unit)
                table.send("x", write = wire::write)
            }
            started.await()
            runCurrent()
            assertEquals(1, table.pendingCount)
            call.cancel()
            call.join()
            assertEquals(0, table.pendingCount)
            assertTrue(call.isCancelled)
        }

    @Test
    fun responsesToIdsThisTableNeverIssuedAndNonResponsesAreIgnored() {
        val table = HostRequestTable()
        assertFalse(table.receive(HostMessage.Success(HostRequestId.Text("h:1"), JsonNull)))
        assertFalse(table.receive(HostMessage.Failure(null, HostError(-32600, "bad"))))
        assertFalse(table.receive(HostMessage.Notification("later/thing")))
    }

    @Test
    fun aTypedCallEncodesParamsAndDecodesTheResult() =
        runTest {
            val table = HostRequestTable()
            val wire = Wire()
            val call = async { table.call(HostMethods.sessionGet, HostSessionGetParams(sessionId = "session-1"), write = wire::write) }
            runCurrent()
            val request = wire.sent.single()
            assertEquals("session/get", request.method)
            assertEquals(JsonObject(mapOf("sessionId" to JsonPrimitive("session-1"))), request.params)
            val response = HostMessage.decode(HostProtocolFixtures.sessionGetResponse) as HostMessage.Success
            table.receive(HostMessage.Success(request.id, response.result))
            assertEquals(42L, call.await().cursor.seq)
        }

    @Test
    fun aResponseThatLandsAsTheTimeoutFiresIsStillDelivered() =
        runTest {
            val table = HostRequestTable()
            val wire = Wire()
            val call = async { runCatching { table.send("turn/send", timeoutMs = 30, write = wire::write) } }
            runCurrent()
            val answer = JsonObject(mapOf("ok" to JsonPrimitive(true)))
            // The timer fires after receive removed the entry but before it completes the caller.
            table.beforeComplete = { advanceTimeBy(31) }
            assertTrue(table.receive(HostMessage.Success(wire.sent[0].id, answer)))
            assertEquals(answer, call.await().getOrThrow())
        }

    @Test
    fun aSendAfterTheConnectionClosedFailsFast() =
        runTest {
            val table = HostRequestTable()
            table.failAll()
            val wire = Wire()
            val thrown = runCatching { table.send("x", write = wire::write) }.exceptionOrNull()
            assertEquals("x", assertIs<HostRequestException.Closed>(thrown).method)
            assertTrue(wire.sent.isEmpty())
            assertEquals(0, table.pendingCount)
        }

    @Test
    fun aCallersOwnTimeoutStaysACancellation() =
        runTest {
            val table = HostRequestTable()
            val wire = Wire()
            val result = withTimeoutOrNull(100) { table.send("x", timeoutMs = 1_000, write = wire::write) }
            assertNull(result)
            assertEquals(0, table.pendingCount)
        }
}
