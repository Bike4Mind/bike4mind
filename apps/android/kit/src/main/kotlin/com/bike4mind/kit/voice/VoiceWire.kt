package com.bike4mind.kit.voice

import com.bike4mind.client.B4MClientJson
import com.bike4mind.kit.environment.ServerEnvironment
import io.ktor.client.HttpClient
import io.ktor.client.request.get
import io.ktor.client.request.post
import io.ktor.client.request.setBody
import io.ktor.client.statement.HttpResponse
import io.ktor.client.statement.bodyAsText
import io.ktor.client.statement.readRawBytes
import io.ktor.http.ContentType
import io.ktor.http.HttpHeaders
import io.ktor.http.contentType
import java.io.IOException
import java.net.URI
import java.net.URISyntaxException
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull

/**
 * Hand-written client for the voice routes. Keep in sync with apps/client/pages/api/v1/client-config.ts,
 * apps/client/pages/api/v1/voice/voices.ts (shape from b4m-core/voice/src/voicesCache.ts) and
 * apps/client/pages/api/ai/tts.ts. Twin of apps/ios B4MKit/Voice/VoiceWire.swift. Responses are read leniently
 * (a bad row is dropped, not fatal), so a server addition never breaks voices.
 */
class VoiceWire(
    private val environment: ServerEnvironment,
    private val http: HttpClient,
) : VoiceApi {
    override suspend fun voiceSessionsEnabled(): Boolean {
        val response = get(CLIENT_CONFIG_PATH)
        val body = response.bodyAsText()
        if (response.status.value !in 200..299) throw error(response.status.value, body)
        val root = parse(body) as? JsonObject ?: throw VoiceWireException.MalformedResponse()
        val flag = ((root["features"] as? JsonObject)?.get("voice_sessions") as? JsonPrimitive)
            ?.takeIf { !it.isString }
        return flag?.booleanOrNull ?: false
    }

    override suspend fun listVoices(): List<VoiceOption> {
        val response = get(VOICES_PATH)
        val body = response.bodyAsText()
        val status = response.status.value
        if (status == 403 || status == 503) throw VoiceWireException.Unavailable()
        if (status !in 200..299) throw error(status, body)
        val rows = (parse(body) as? JsonObject)?.get("voices") as? JsonArray ?: throw VoiceWireException.MalformedResponse()
        return rows.mapNotNull { (it as? JsonObject)?.let(::voice) }
    }

    override suspend fun synthesizeSpeech(text: String, voiceId: String): ByteArray {
        val request = SpeechBody(text, provider = "elevenlabs", voice = voiceId, format = "mp3", encoding = "binary", preview = true)
        val response = send {
            http.post("${environment.baseUrl}$SPEECH_PATH") {
                contentType(ContentType.Application.Json)
                setBody(B4MClientJson.encodeToString(SpeechBody.serializer(), request))
            }
        }
        return speech(response.status.value, response.headers[HttpHeaders.ContentType], response.readRawBytes())
    }

    private suspend fun get(path: String): HttpResponse = send { http.get("${environment.baseUrl}$path") }

    private suspend fun send(call: suspend () -> HttpResponse): HttpResponse =
        try {
            call()
        } catch (e: IOException) {
            throw VoiceWireException.Offline()
        }

    private fun voice(row: JsonObject): VoiceOption? {
        val id = row["id"].string()?.takeIf { it.isNotEmpty() } ?: return null
        val name = row["name"].string() ?: return null
        val labels = (row["labels"] as? JsonObject).orEmpty().mapNotNull { (key, value) ->
            value.string()?.let { key to it }
        }.toMap()
        return VoiceOption(id, name, labels, row["previewUrl"].string()?.takeIf(::isHttps))
    }

    /** No defaults: [B4MClientJson] omits default values, and the server must see every field. */
    @Serializable
    private data class SpeechBody(
        val text: String,
        val provider: String,
        // Without `voice` the server speaks in the account's web `preferredVoice`.
        val voice: String,
        val format: String,
        val encoding: String,
        // Without `preview` every spoken reply chunk is saved to the user's Files.
        val preview: Boolean,
    )

    internal companion object {
        const val CLIENT_CONFIG_PATH = "/api/v1/client-config"
        const val VOICES_PATH = "/api/v1/voice/voices"
        const val SPEECH_PATH = "/api/ai/tts"

        private val lenient = Json { ignoreUnknownKeys = true }

        private fun parse(body: String): JsonElement? = runCatching { lenient.parseToJsonElement(body) }.getOrNull()

        private fun JsonElement?.string(): String? = (this as? JsonPrimitive)?.takeIf { it.isString }?.content

        private fun isHttps(url: String): Boolean =
            try {
                URI(url).scheme?.lowercase() == "https"
            } catch (_: URISyntaxException) {
                false
            }

        private fun JsonObject?.orEmpty(): JsonObject = this ?: JsonObject(emptyMap())

        /** The clip from a speech answer, or the typed reason there is none. */
        internal fun speech(status: Int, contentType: String?, body: ByteArray): ByteArray =
            when {
                status == 200 -> {
                    if (contentType != null && !contentType.lowercase().startsWith("audio/")) {
                        throw VoiceWireException.MalformedResponse()
                    }
                    if (body.isEmpty()) throw VoiceWireException.MalformedResponse()
                    body
                }
                status == 202 -> throw VoiceWireException.Pending()
                status in 200..299 -> throw VoiceWireException.MalformedResponse()
                else -> throw error(status, body.decodeToString())
            }

        internal fun error(status: Int, body: String): VoiceWireException {
            val code = errorCode(body)
            return when {
                // A coded 401 is the provider's credential failing (tts.ts), not the user's session.
                status == 401 && code == "provider_not_configured" -> VoiceWireException.Unavailable()
                status == 401 && code != null -> VoiceWireException.Rejected(401)
                status == 401 -> VoiceWireException.SignedOut()
                status == 422 && code == "insufficient_credits" -> VoiceWireException.InsufficientCredits()
                status == 429 -> VoiceWireException.RateLimited()
                status in 400..499 -> VoiceWireException.Rejected(status)
                else -> VoiceWireException.Server(status)
            }
        }

        private fun errorCode(body: String): String? =
            ((parse(body) as? JsonObject)?.get("errorCode")).string()?.takeIf { it.isNotEmpty() }
    }
}
