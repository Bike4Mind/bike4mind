package com.bike4mind.kit.voice

import com.bike4mind.kit.environment.ServerEnvironment
import com.bike4mind.kit.networking.B4MTransport
import com.bike4mind.kit.networking.BearerTokens
import com.bike4mind.kit.networking.ClientIdentity
import com.bike4mind.kit.networking.ClientUpgradeSignal
import io.ktor.client.HttpClient
import io.ktor.client.engine.mock.MockEngine
import io.ktor.client.engine.mock.respond
import io.ktor.client.request.HttpRequestData
import io.ktor.http.HttpHeaders
import io.ktor.http.HttpMethod
import io.ktor.http.HttpStatusCode
import io.ktor.http.content.TextContent
import io.ktor.http.headersOf
import java.io.IOException
import kotlin.test.Test
import kotlin.test.assertContentEquals
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.boolean
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.Json

class VoiceWireTest {
    // Fixtures mirror apps/client/pages/api/v1/client-config.ts, apps/client/pages/api/v1/voice/voices.ts
    // and apps/client/pages/api/ai/tts.ts.
    private val environment = ServerEnvironment.Custom("https://app.example.test")
    private val requests = mutableListOf<HttpRequestData>()

    private fun wire(
        status: Int = 200,
        body: ByteArray = ByteArray(0),
        contentType: String? = null,
    ): VoiceWire {
        val headers = if (contentType == null) headersOf() else headersOf(HttpHeaders.ContentType, contentType)
        return VoiceWire(
            environment,
            HttpClient(MockEngine { request ->
                requests.add(request)
                respond(body, HttpStatusCode.fromValue(status), headers)
            }),
        )
    }

    private fun wire(status: Int = 200, json: String, contentType: String? = "application/json") =
        wire(status, json.encodeToByteArray(), contentType)

    @Test
    fun clientConfigReadsTheVoiceSessionsFlag() = runTest {
        val enabled = wire(json = """{"features":{"voice_sessions":true,"artifacts":false}}""").voiceSessionsEnabled()

        assertTrue(enabled)
        val request = requests.single()
        assertEquals(HttpMethod.Get, request.method)
        assertEquals("/api/v1/client-config", request.url.encodedPath)
    }

    @Test
    fun missingVoiceSessionsKeyReadsAsOff() = runTest {
        assertEquals(false, wire(json = """{"features":{}}""").voiceSessionsEnabled())
    }

    @Test
    fun clientConfigFailureIsTyped() = runTest {
        val error = voiceError { wire(status = 500).voiceSessionsEnabled() }
        assertEquals("server(500)", error?.shape())
    }

    @Test
    fun voicesParseWithAndWithoutPreviewUrl() = runTest {
        val voices = wire(
            json = """{"voices":[{"id":"v1","name":"Alice","labels":{"accent":"british","gender":"female"},"previewUrl":"https://eleven.example/v1.mp3"},{"id":"v2","name":"Bob","labels":{}},{"id":"v3","name":"Cy","labels":{},"previewUrl":null},{"id":"v4","name":"Di","previewUrl":"not a url"}]}""",
        ).listVoices()

        assertEquals(listOf("v1", "v2", "v3", "v4"), voices.map { it.id })
        assertEquals(mapOf("accent" to "british", "gender" to "female"), voices[0].labels)
        assertEquals("https://eleven.example/v1.mp3", voices[0].previewUrl)
        assertNull(voices[1].previewUrl)
        assertNull(voices[2].previewUrl)
        assertNull(voices[3].previewUrl)
        assertEquals(emptyMap(), voices[3].labels)
        assertEquals("/api/v1/voice/voices", requests.single().url.encodedPath)
    }

    @Test
    fun aPreviewThatIsNotHttpsIsDropped() = runTest {
        val voices = wire(
            json = """{"voices":[{"id":"v1","name":"A","previewUrl":"http://eleven.example/v1.mp3"},{"id":"v2","name":"B","previewUrl":"HTTPS://eleven.example/v2.mp3"}]}""",
        ).listVoices()

        assertNull(voices[0].previewUrl)
        assertEquals("HTTPS://eleven.example/v2.mp3", voices[1].previewUrl)
    }

    @Test
    fun rowsWithoutAnIdOrNameAreDroppedAndNonStringLabelsSkipped() = runTest {
        val voices = wire(
            json = """{"voices":[{"id":"","name":"Empty"},{"name":"NoId"},{"id":"v2"},{"id":"v1","name":"Ok","labels":{"accent":"x","age":3}}]}""",
        ).listVoices()

        assertEquals(listOf("v1"), voices.map { it.id })
        assertEquals(mapOf("accent" to "x"), voices[0].labels)
    }

    @Test
    fun anEmptyCatalogIsNotAnError() = runTest {
        assertEquals(emptyList(), wire(json = """{"voices":[]}""").listVoices())
    }

    @Test
    fun aNonArrayCatalogIsMalformed() = runTest {
        val error = voiceError { wire(json = """{"voices":{"id":"v1"}}""").listVoices() }
        assertEquals("malformedResponse", error?.shape())
    }

    @Test
    fun catalogSwitchedOffOrUnconfiguredIsUnavailable() = runTest {
        for (status in listOf(403, 503)) {
            val error = voiceError { wire(status, json = """{"error":"Voice v2 is not enabled"}""").listVoices() }
            assertEquals("unavailable", error?.shape(), "status $status")
        }
    }

    @Test
    fun speechRequestAsksForAPreviewClipInTheChosenVoice() = runTest {
        val clip = byteArrayOf(0xFF.toByte(), 0xFB.toByte(), 0x90.toByte(), 0x00)
        val audio = wire(body = clip, contentType = "audio/mpeg").synthesizeSpeech("Hello there", "v1")

        assertContentEquals(clip, audio)
        val request = requests.single()
        assertEquals(HttpMethod.Post, request.method)
        assertEquals("/api/ai/tts", request.url.encodedPath)
        val sent: JsonObject = Json.parseToJsonElement((request.body as TextContent).text).jsonObject
        assertEquals(true, sent.getValue("preview").jsonPrimitive.boolean)
        assertEquals("v1", sent.getValue("voice").jsonPrimitive.content)
        assertEquals("elevenlabs", sent.getValue("provider").jsonPrimitive.content)
        assertEquals("mp3", sent.getValue("format").jsonPrimitive.content)
        assertEquals("binary", sent.getValue("encoding").jsonPrimitive.content)
        assertEquals("Hello there", sent.getValue("text").jsonPrimitive.content)
    }

    @Test
    fun speechStatusesMapToTypedErrors() = runTest {
        val cases = listOf(
            Triple(202, """{"id":"job-1","status":"running"}""", "pending"),
            Triple(403, "", "rejected(403)"),
            Triple(404, "", "rejected(404)"),
            Triple(413, "", "rejected(413)"),
            Triple(422, """{"error":"TTS request rejected"}""", "rejected(422)"),
            Triple(422, """{"error":"Not enough credits","errorCode":"insufficient_credits"}""", "insufficientCredits"),
            Triple(429, "", "rateLimited"),
            Triple(502, "", "server(502)"),
            Triple(504, "", "server(504)"),
        )
        for ((status, body, expected) in cases) {
            val error = voiceError { wire(status, json = body).synthesizeSpeech("Hi", "v1") }
            assertEquals(expected, error?.shape(), "status $status")
        }
    }

    @Test
    fun aProviderCredentialFailureFallsBackWithoutEndingTheSession() = runTest {
        val cases = listOf("provider_not_configured" to "unavailable", "provider_rejected" to "rejected(401)")
        for ((code, expected) in cases) {
            requests.clear()
            val error = voiceError {
                wire(401, json = """{"error":"TTS failed","errorCode":"$code"}""").synthesizeSpeech("Hi", "v1")
            }
            assertEquals(expected, error?.shape(), code)
            assertEquals(1, requests.size, code)
        }
    }

    @Test
    fun provider401UsesTheActualTransportWithoutRefreshingOrReplaying() = runTest {
        for ((code, expected) in listOf("provider_not_configured" to "unavailable", "provider_rejected" to "rejected(401)")) {
            val tokens = RecordingTokens()
            var posts = 0
            val http = HttpClient(MockEngine {
                posts += 1
                respond("""{"errorCode":"$code"}""", HttpStatusCode.Unauthorized, headersOf(HttpHeaders.ContentType, "application/json"))
            }) {
                B4MTransport(ClientIdentity.android("1.0.0"), ClientUpgradeSignal(), tokens).install(this)
            }
            try {
                val error = voiceError { VoiceWire(environment, http).synthesizeSpeech("Hi", "v1") }
                assertEquals(expected, error?.shape(), code)
                assertEquals(1, posts, code)
                assertEquals(0, tokens.refreshes, code)
            } finally {
                http.close()
            }
        }
    }

    @Test
    fun actualTransportStillRefreshesBareAuthAndOther401sOnce() = runTest {
        for (body in listOf("""{"error":"Authentication required"}""", """{"errorCode":"token_expired"}""", "not json", """{"errorCode":401}""")) {
            val tokens = RecordingTokens()
            val authorizations = mutableListOf<String?>()
            val clip = byteArrayOf(1, 2, 3)
            val http = HttpClient(MockEngine { request ->
                authorizations.add(request.headers[HttpHeaders.Authorization])
                if (authorizations.size == 1) {
                    respond(body, HttpStatusCode.Unauthorized, headersOf(HttpHeaders.ContentType, "application/json"))
                } else {
                    respond(clip, HttpStatusCode.OK, headersOf(HttpHeaders.ContentType, "audio/mpeg"))
                }
            }) {
                B4MTransport(ClientIdentity.android("1.0.0"), ClientUpgradeSignal(), tokens).install(this)
            }
            try {
                assertContentEquals(clip, VoiceWire(environment, http).synthesizeSpeech("Hi", "v1"))
                assertEquals(listOf<String?>("Bearer old", "Bearer new"), authorizations)
                assertEquals(1, tokens.refreshes)
            } finally {
                http.close()
            }
        }
    }

    @Test
    fun unrefreshableAuthBodyStillReachesVoiceWire() = runTest {
        var calls = 0
        val tokens = RecordingTokens(replacement = null)
        val http = HttpClient(MockEngine {
            calls += 1
            respond("""{"error":"Authentication required"}""", HttpStatusCode.Unauthorized, headersOf(HttpHeaders.ContentType, "application/json"))
        }) {
            B4MTransport(ClientIdentity.android("1.0.0"), ClientUpgradeSignal(), tokens).install(this)
        }
        try {
            assertEquals("signedOut", voiceError { VoiceWire(environment, http).synthesizeSpeech("Hi", "v1") }?.shape())
            assertEquals(1, calls)
            assertEquals(1, tokens.refreshes)
        } finally {
            http.close()
        }
    }

    private class RecordingTokens(private val replacement: String? = "new") : BearerTokens {
        var refreshes = 0
        override fun accessToken(): String = "old"
        override suspend fun refreshAfterUnauthorized(rejectedAccessToken: String?): String? {
            assertEquals("old", rejectedAccessToken)
            refreshes += 1
            return replacement
        }
    }

    @Test
    fun anUncodedSpeech401StillEndsTheSession() = runTest {
        val error = voiceError {
            wire(401, json = """{"error":"Authentication required"}""").synthesizeSpeech("Hi", "v1")
        }
        assertEquals("signedOut", error?.shape())
    }

    @Test
    fun speechOfflineIsTyped() = runTest {
        val offline = VoiceWire(environment, HttpClient(MockEngine { throw IOException("no network") }))
        val error = voiceError { offline.synthesizeSpeech("Hi", "v1") }
        assertEquals("offline", error?.shape())
    }

    @Test
    fun speechRejectsANonAudioOrEmptySuccess() {
        assertFailsWith<VoiceWireException.MalformedResponse> {
            VoiceWire.speech(200, "application/json", """{"url":"x"}""".encodeToByteArray())
        }
        assertFailsWith<VoiceWireException.MalformedResponse> {
            VoiceWire.speech(200, "audio/mpeg", ByteArray(0))
        }
        assertContentEquals(byteArrayOf(1), VoiceWire.speech(200, "audio/mpeg", byteArrayOf(1)))
    }
}
