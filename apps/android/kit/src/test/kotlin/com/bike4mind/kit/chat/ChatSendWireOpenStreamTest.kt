package com.bike4mind.kit.chat

import com.bike4mind.kit.auth.AuthSession
import com.bike4mind.kit.environment.ServerEnvironment
import com.bike4mind.kit.networking.B4MTransport
import com.bike4mind.kit.networking.BearerTokens
import com.bike4mind.kit.networking.ClientIdentity
import com.bike4mind.kit.networking.ClientUpgradeSignal
import io.ktor.client.HttpClient
import io.ktor.client.engine.okhttp.OkHttp
import java.io.IOException
import java.io.InputStream
import java.io.OutputStream
import java.net.ServerSocket
import java.net.Socket
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import kotlin.concurrent.thread
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertTrue
import kotlinx.coroutines.runBlocking

/**
 * The app's engine is OkHttp, which blocks on a socket read (the turn stream must not be waited out to its end) and
 * silently replays a request whose reused connection drops (a turn must not be posted twice).
 */
class ChatSendWireOpenStreamTest {
    private class Request(val head: String, val body: String) {
        val isTurn get() = head.startsWith("POST /api/v1/turns")
        val authorization get() = Regex("(?i)authorization: (.*)\r\n").find(head)?.groupValues?.get(1)
    }

    private val turnEvent = "data: {\"type\":\"turn\",\"quest_id\":\"q1\",\"session_id\":\"s1\"}\n\n"

    /** A complete, length-delimited answer ending at the turn event, so the connection goes back to the pool. */
    private fun OutputStream.answerTurn() {
        val head = "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: ${turnEvent.length}\r\n\r\n"
        write((head + turnEvent).toByteArray())
        flush()
    }

    private fun OutputStream.answerUnauthorized() {
        write("HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\n\r\n".toByteArray())
        flush()
    }

    /** Accepts connections until closed; [onRequest] gets each request with its 1-based number on that connection and returns false to close it. */
    private class FakeServer(private val onRequest: (Request, Int, Socket) -> Boolean) : AutoCloseable {
        private val server = ServerSocket(0)
        val requests = CopyOnWriteArrayList<Request>()
        val baseUrl get() = "http://127.0.0.1:${server.localPort}"
        private val acceptor = thread(isDaemon = true) {
            try {
                while (true) {
                    val socket = server.accept()
                    thread(isDaemon = true) {
                        socket.use {
                            var number = 0
                            while (true) {
                                val request = readRequest(it.getInputStream()) ?: break
                                if (request.head.startsWith("GET /api/v1/client-config?billing_scope=personal ")) {
                                    val json = chatConfigJson("m", listOf("m"))
                                    val headers = "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: ${json.toByteArray().size}\r\n\r\n"
                                    socket.getOutputStream().apply {
                                        write((headers + json).toByteArray())
                                        flush()
                                    }
                                    continue
                                }
                                requests += request
                                if (!onRequest(request, ++number, it)) break
                            }
                        }
                    }
                }
            } catch (_: IOException) {
                // Closed.
            }
        }

        override fun close() {
            server.close()
            acceptor.join(5_000)
        }
    }

    private fun wire(baseUrl: String, http: HttpClient) =
        ChatSendWire(ServerEnvironment.Custom(baseUrl), http, DefaultChatModel(), AuthSession.LoginIdentity())

    @Test
    fun sendReturnsAtTheTurnEventWhileTheServerKeepsTheStreamOpen() {
        val release = CountDownLatch(1)
        FakeServer { _, _, socket ->
            val event = turnEvent
            val head = "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\n\r\n"
            socket.getOutputStream().apply {
                write((head + event.length.toString(16) + "\r\n" + event + "\r\n").toByteArray())
                flush()
            }
            release.await(30, TimeUnit.SECONDS)
            false
        }.use { server ->
            val http = HttpClient(OkHttp.create())
            val wire = wire(server.baseUrl, http)

            var receipt: ChatReceipt? = null
            val sending = thread { receipt = runBlocking { wire.send("Hi", "s1") } }
            sending.join(10_000)
            val returned = !sending.isAlive
            // Free a stuck send so the test never leaves a thread behind.
            release.countDown()
            sending.join(5_000)
            http.close()

            assertTrue(returned, "send was still waiting on the open stream after 10 seconds")
            assertEquals(ChatReceipt.Accepted("q1", "s1"), receipt)
        }
    }

    @Test
    fun aTurnWhoseReusedConnectionDropsAfterTheServerReadItIsPostedOnce() {
        val answered = AtomicInteger()
        FakeServer { _, _, socket ->
            if (answered.incrementAndGet() == 1) {
                socket.getOutputStream().answerTurn()
                true
            } else {
                false
            }
        }.use { server ->
            val http = HttpClient(OkHttp.create())
            val wire = wire(server.baseUrl, http)

            runBlocking { wire.send("First", "s1") }
            assertFailsWith<IOException> { runBlocking { wire.send("Second", "s1") } }
            http.close()

            val turns = server.requests.filter { it.isTurn }
            assertEquals(listOf("First", "Second"), turns.map { Regex("\"message\":\"(\\w+)\"").find(it.body)!!.groupValues[1] })
        }
    }

    @Test
    fun anExpiredTokenIsRefreshedAndTheTurnResentOverTheRealEngine() {
        FakeServer { request, _, socket ->
            val out = socket.getOutputStream()
            if (request.authorization == "Bearer old") out.answerUnauthorized() else out.answerTurn()
            true
        }.use { server ->
            val tokens = object : BearerTokens {
                private var current = "old"

                override fun accessToken() = current

                override suspend fun refreshAfterUnauthorized(rejectedAccessToken: String?): String {
                    current = "new"
                    return current
                }
            }
            val http = HttpClient(OkHttp.create()) {
                B4MTransport(ClientIdentity.android("1.4"), ClientUpgradeSignal(), tokens).install(this)
            }

            val receipt = runBlocking { wire(server.baseUrl, http).send("Hi", "s1") }
            http.close()

            assertEquals(ChatReceipt.Accepted("q1", "s1"), receipt)
            assertEquals(listOf("Bearer old", "Bearer new"), server.requests.map { it.authorization })
            assertEquals(server.requests[0].body, server.requests[1].body)
        }
    }

    private companion object {
        private fun readRequest(input: InputStream): Request? {
            var head = ""
            while (!head.endsWith("\r\n\r\n")) {
                val next = input.read()
                if (next < 0) return null
                head += next.toChar()
            }
            val length = Regex("(?i)content-length: (\\d+)").find(head)?.groupValues?.get(1)?.toInt() ?: 0
            return Request(head, String(ByteArray(length) { input.read().toByte() }, Charsets.UTF_8))
        }
    }
}
