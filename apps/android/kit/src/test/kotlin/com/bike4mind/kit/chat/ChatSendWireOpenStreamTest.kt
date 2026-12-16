package com.bike4mind.kit.chat

import com.bike4mind.kit.environment.ServerEnvironment
import io.ktor.client.HttpClient
import io.ktor.client.engine.okhttp.OkHttp
import java.net.ServerSocket
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import kotlin.concurrent.thread
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue
import kotlinx.coroutines.runBlocking

/** The app's engine is OkHttp, which blocks on a socket read: the turn stream must not be waited out to its end. */
class ChatSendWireOpenStreamTest {
    @Test
    fun sendReturnsAtTheTurnEventWhileTheServerKeepsTheStreamOpen() {
        val release = CountDownLatch(1)
        ServerSocket(0).use { server ->
            val serving = thread {
                server.accept().use { socket ->
                    val input = socket.getInputStream()
                    var seen = ""
                    while (!seen.endsWith("\r\n\r\n")) seen += input.read().toChar()
                    val length = Regex("(?i)content-length: (\\d+)").find(seen)!!.groupValues[1].toInt()
                    repeat(length) { input.read() }
                    val event = "data: {\"type\":\"turn\",\"quest_id\":\"q1\",\"session_id\":\"s1\"}\n\n"
                    val head = "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\n\r\n"
                    socket.getOutputStream().apply {
                        write((head + event.length.toString(16) + "\r\n" + event + "\r\n").toByteArray())
                        flush()
                    }
                    release.await(30, TimeUnit.SECONDS)
                }
            }
            val http = HttpClient(OkHttp.create())
            val model = DefaultChatModel({ chatConfig("m", listOf("m")) }, { "u1" })
            val wire = ChatSendWire(ServerEnvironment.Custom("http://127.0.0.1:${server.localPort}"), http, model)

            var receipt: ChatReceipt? = null
            val sending = thread { receipt = runBlocking { wire.send("Hi", "s1") } }
            sending.join(10_000)
            val returned = !sending.isAlive
            // Free a stuck send so the test never leaves a thread behind.
            release.countDown()
            serving.join(5_000)
            sending.join(5_000)
            http.close()

            assertTrue(returned, "send was still waiting on the open stream after 10 seconds")
            assertEquals(ChatReceipt.Accepted("q1", "s1"), receipt)
        }
    }
}
