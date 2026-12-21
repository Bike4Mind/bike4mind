package com.bike4mind.kit.chat

import com.bike4mind.client.B4MClientJson
import com.bike4mind.client.models.GetClientConfigResponse200
import com.bike4mind.kit.auth.AuthSession
import com.bike4mind.kit.environment.ServerEnvironment
import com.bike4mind.kit.networking.ApiException
import io.ktor.client.HttpClient
import io.ktor.client.request.accept
import io.ktor.client.request.delete
import io.ktor.client.request.get
import io.ktor.client.request.parameter
import io.ktor.client.request.post
import io.ktor.client.request.preparePost
import io.ktor.client.request.setBody
import io.ktor.client.statement.bodyAsChannel
import io.ktor.client.statement.bodyAsText
import io.ktor.http.ContentType
import io.ktor.http.content.OutgoingContent
import io.ktor.http.contentType
import io.ktor.http.isSuccess
import io.ktor.utils.io.ByteReadChannel
import io.ktor.utils.io.readUTF8Line
import java.time.Instant
import java.time.ZoneOffset
import java.time.format.DateTimeFormatter
import java.util.Locale
import kotlinx.coroutines.CancellationException
import kotlinx.serialization.SerializationException
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.put

/** What a send answered: the quest whose reply will arrive over the socket. */
sealed interface ChatReceipt {
    data class Accepted(val questId: String, val sessionId: String?) : ChatReceipt

    /** A refusal up front, e.g. `insufficient_credits`. The send routes answer those with an error status, so nothing produces it now. */
    data class Refused(val errorCode: String?, val message: String?) : ChatReceipt
}

/**
 * Hand-written send: POST /api/v1/sessions for a new conversation, then POST /api/v1/turns, which answers with an SSE
 * stream. Hand-written because the turn route streams, which the generated client buffers whole. The reply itself
 * arrives over the socket, so the stream is read only up to its `turn` event. Twin of apps/ios Chat/ChatSendWire.swift;
 * [http] carries the B4MTransport (auth, identity, 426).
 */
class ChatSendWire(
    private val environment: ServerEnvironment,
    private val http: HttpClient,
    private val defaultModel: DefaultChatModel,
    private val login: AuthSession.LoginIdentity,
    private val now: () -> Long = System::currentTimeMillis,
) {
    /**
     * Sends into [sessionId], or starts a new session when it is null (the receipt then names it). [fileIds] are
     * uploaded files that have scanned clean (see capture/CaptureWire.kt). [beforeSessionRequest] lets a caller
     * verify a new chat is still needed after resolving the model. [onTurnRequest] runs with the target session
     * just before the turn is posted, so a caller can record that a send may have reached the server.
     */
    suspend fun send(
        message: String,
        sessionId: String?,
        fileIds: List<String> = emptyList(),
        beforeSessionRequest: suspend () -> Unit = {},
        onTurnRequest: suspend (sessionId: String) -> Unit = {},
    ): ChatReceipt {
        val model = defaultModel.modelId(login, ::fetchPersonalModelConfig)
        val createdSessionId = if (sessionId == null) {
            beforeSessionRequest()
            createSession()
        } else null
        val target = sessionId ?: createdSessionId!!
        onTurnRequest(target)
        try {
            return postTurn(target, message, model, fileIds)
        } catch (error: ApiException) {
            if (error.status == 400) defaultModel.invalidate()
            // A 4xx was refused before any turn existed, so the empty session would only clutter the list. A 5xx
            // or a lost connection may follow a turn that was created, so those keep it.
            if (createdSessionId != null && error.status in 400..499) deleteQuietly(createdSessionId)
            throw error
        }
    }

    private suspend fun fetchPersonalModelConfig(): GetClientConfigResponse200 {
        // The turn bills personal credits, so resolve availability against the same payer.
        val response = http.get(environment.baseUrl + "/api/v1/client-config") {
            parameter("billing_scope", "personal")
        }
        if (!response.status.isSuccess()) throw ApiException(response.status.value)
        return B4MClientJson.decodeFromString(GetClientConfigResponse200.serializer(), response.bodyAsText())
    }

    private suspend fun createSession(): String {
        val name = newSessionName()
        val body = buildJsonObject {
            put("name", name)
            put("autoNamePlaceholder", name)
        }
        val response = http.post(environment.baseUrl + "/api/v1/sessions") {
            contentType(ContentType.Application.Json)
            setBody(B4MClientJson.encodeToString(JsonObject.serializer(), body))
        }
        if (!response.status.isSuccess()) throw ApiException(response.status.value)
        val created = eventIn(response.bodyAsText())
        return created?.get("id")?.stringOrNull() ?: throw ApiException(502)
    }

    private suspend fun postTurn(sessionId: String, message: String, model: String, fileIds: List<String>): ChatReceipt {
        // Built as a JsonObject: the explicit null and the false flags must reach the wire, which B4MClientJson
        // drops from a data class. A null organization_id bills the user's personal credits.
        val files = fileIds.takeIf { it.isNotEmpty() }?.let { ids -> JsonArray(ids.map(::JsonPrimitive)) }
        val body = buildJsonObject {
            put("session_id", sessionId)
            put("message", message)
            put("model", model)
            put("organization_id", JsonNull)
            if (files != null) put("message_file_ids", files)
            put(
                "composer",
                buildJsonObject {
                    put("tools", JsonArray(emptyList()))
                    put("enableMementos", false)
                    put("enableAgents", false)
                    put("enableArtifacts", false)
                    if (files != null) put("messageOnlyFileIds", files)
                },
            )
        }
        val json = B4MClientJson.encodeToString(JsonObject.serializer(), body).toByteArray()
        return http.preparePost(environment.baseUrl + "/api/v1/turns") {
            accept(ContentType.Text.EventStream)
            // A one-shot body: OkHttp replays a plain String body when a reused connection drops, and a turn must not
            // be posted twice. Each write makes a fresh channel, so the transport's 401 retry can still resend it.
            setBody(
                object : OutgoingContent.ReadChannelContent() {
                    override val contentType = ContentType.Application.Json
                    override val contentLength = json.size.toLong()

                    override fun readFrom(): ByteReadChannel = ByteReadChannel(json)
                },
            )
        }.execute { response ->
            if (!response.status.isSuccess()) throw ApiException(response.status.value)
            val channel = response.bodyAsChannel()
            while (true) {
                val line = channel.readUTF8Line() ?: break
                if (!line.startsWith("data:")) continue
                val event = eventIn(line.removePrefix("data:")) ?: continue
                when (event.get("type")?.stringOrNull()) {
                    "turn" -> {
                        val questId = event.get("quest_id")?.stringOrNull() ?: continue
                        return@execute ChatReceipt.Accepted(questId, event.get("session_id")?.stringOrNull() ?: sessionId)
                    }
                    "error" -> break
                }
            }
            // The turn may or may not exist, so this is transient.
            throw ApiException(502)
        }
    }

    private suspend fun deleteQuietly(sessionId: String) {
        try {
            http.delete(environment.baseUrl + "/api/sessions/$sessionId")
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (_: Exception) {
            // Best effort: the empty session is only clutter.
        }
    }

    private fun newSessionName(): String = "New chat - " + NAME_TIME.format(Instant.ofEpochMilli(now())) + " UTC"

    private fun eventIn(line: String): JsonObject? = try {
        B4MClientJson.parseToJsonElement(line.trim()) as? JsonObject
    } catch (_: SerializationException) {
        null
    }

    private fun JsonElement.stringOrNull(): String? =
        (this as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull

    private companion object {
        val NAME_TIME: DateTimeFormatter = DateTimeFormatter.ofPattern("yyyy-MM-dd HH:mm", Locale.ROOT).withZone(ZoneOffset.UTC)
    }
}
