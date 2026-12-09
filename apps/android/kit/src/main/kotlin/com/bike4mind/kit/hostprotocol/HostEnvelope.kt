package com.bike4mind.kit.hostprotocol

import kotlinx.serialization.SerializationException
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.doubleOrNull
import kotlinx.serialization.json.longOrNull

/**
 * A request id. A client numbers its own requests with integers; a host that asks the client something uses
 * string ids prefixed `h:`, so the two never collide on one stream.
 */
sealed interface HostRequestId {
    data class Numeric(val value: Long) : HostRequestId

    data class Text(val value: String) : HostRequestId

    val isHostIssued: Boolean get() = this is Text && value.startsWith(HOST_ISSUED_PREFIX)

    companion object {
        /** Prefix of every id a host issues (protocol 1.6). */
        const val HOST_ISSUED_PREFIX = "h:"
    }
}

/** The `error` member of a failure response. */
data class HostError(val code: Int, val message: String, val data: JsonElement? = null)

/**
 * One JSON-RPC 2.0 message of the host protocol, classified like the host's own envelope parser for every shape
 * a host emits: `method` and `id` is a request, `method` and no `id` a notification, `result` a success and
 * `error` a failure (its `id` key present, null when unreadable). Anything else, or a `jsonrpc` other than
 * "2.0", does not parse. A `null` `params` or `error.data` reads as absent.
 */
sealed interface HostMessage {
    data class Request(val id: HostRequestId, val method: String, val params: JsonElement? = null) : HostMessage

    data class Notification(val method: String, val params: JsonElement? = null) : HostMessage

    data class Success(val id: HostRequestId, val result: JsonElement) : HostMessage

    /** [id] is null when the request it answers was too malformed to read an id from. */
    data class Failure(val id: HostRequestId?, val error: HostError) : HostMessage

    /** The message as one frame's JSON text. */
    fun encode(): String = HostJson.encodeToString(JsonElement.serializer(), toJson())

    fun toJson(): JsonObject = buildJsonObject {
        put("jsonrpc", JsonPrimitive(VERSION))
        when (val message = this@HostMessage) {
            is Request -> {
                put("id", message.id.toJson())
                put("method", JsonPrimitive(message.method))
                message.params?.let { put("params", it) }
            }
            is Notification -> {
                put("method", JsonPrimitive(message.method))
                message.params?.let { put("params", it) }
            }
            is Success -> {
                put("id", message.id.toJson())
                put("result", message.result)
            }
            is Failure -> {
                put("id", message.id?.toJson() ?: JsonNull)
                put(
                    "error",
                    buildJsonObject {
                        put("code", JsonPrimitive(message.error.code))
                        put("message", JsonPrimitive(message.error.message))
                        message.error.data?.let { put("data", it) }
                    },
                )
            }
        }
    }

    companion object {
        private const val VERSION = "2.0"

        /** Parses one message from its JSON text; throws [SerializationException] when it is not a valid message. */
        fun decode(text: String): HostMessage = parse(HostJson.parseToJsonElement(text))

        fun parse(element: JsonElement): HostMessage {
            val obj = element as? JsonObject ?: throw SerializationException("A host message is a JSON object")
            val version = (obj["jsonrpc"] as? JsonPrimitive)?.takeIf { it.isString }?.content
            if (version != VERSION) throw SerializationException("Unsupported jsonrpc version $version")
            val params = obj["params"]?.takeUnless { it is JsonNull }
            return when {
                "method" in obj -> {
                    val method = obj.string("method")
                    if ("id" in obj) Request(parseId(obj.getValue("id")), method, params) else Notification(method, params)
                }
                "error" in obj -> {
                    if ("result" in obj) throw SerializationException("A response carries a result or an error, not both")
                    val idElement = obj["id"] ?: throw SerializationException("A failure response needs an id (or null)")
                    val id = idElement.takeUnless { it is JsonNull }?.let(::parseId)
                    Failure(id, parseError(obj.getValue("error")))
                }
                "result" in obj ->
                    Success(
                        parseId(obj["id"] ?: throw SerializationException("A response needs an id")),
                        obj.getValue("result"),
                    )
                else -> throw SerializationException("Not a request, notification or response")
            }
        }

        private fun JsonObject.string(key: String): String =
            (this[key] as? JsonPrimitive)?.takeIf { it.isString }?.content
                ?: throw SerializationException("'$key' must be a string")

        /** The integer a JSON number denotes ("1" and "1.0" alike), or null for anything else. */
        private fun JsonPrimitive.integral(): Long? {
            longOrNull?.let { return it }
            val value = doubleOrNull ?: return null
            return if (value % 1.0 == 0.0 && value >= -9.007199254740991E15 && value <= 9.007199254740991E15) value.toLong() else null
        }

        private fun parseId(element: JsonElement): HostRequestId {
            val primitive = element as? JsonPrimitive ?: throw SerializationException("A request id is a string or an integer")
            if (primitive is JsonNull) throw SerializationException("A request id is a string or an integer")
            if (primitive.isString) return HostRequestId.Text(primitive.content)
            return HostRequestId.Numeric(primitive.integral() ?: throw SerializationException("A request id is a string or an integer"))
        }

        private fun parseError(element: JsonElement): HostError {
            val obj = element as? JsonObject ?: throw SerializationException("error must be an object")
            val code = (obj["code"] as? JsonPrimitive)?.takeIf { !it.isString }?.integral()?.takeIf { it in Int.MIN_VALUE..Int.MAX_VALUE }
                ?: throw SerializationException("error.code must be an integer")
            return HostError(code.toInt(), obj.string("message"), obj["data"]?.takeUnless { it is JsonNull })
        }
    }
}

private fun HostRequestId.toJson(): JsonPrimitive =
    when (this) {
        is HostRequestId.Numeric -> JsonPrimitive(value)
        is HostRequestId.Text -> JsonPrimitive(value)
    }
