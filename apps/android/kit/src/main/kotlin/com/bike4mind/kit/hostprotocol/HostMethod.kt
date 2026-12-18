package com.bike4mind.kit.hostprotocol

import kotlinx.serialization.KSerializer
import kotlinx.serialization.SerializationException
import kotlinx.serialization.json.JsonElement

/**
 * The capability (and the protocol minor it first appeared in) a host must advertise before a method may be
 * called. The phone declares no client capabilities of its own, so it calls only what the host serves.
 */
data class HostMethodRequirement(val capability: String, val sinceMinor: Int)

/** A host method with its parameter and result serializers. The descriptors live in [HostMethods], generated from the schema. */
class HostMethod<P, R>(
    val name: String,
    val paramsSerializer: KSerializer<P>,
    val resultSerializer: KSerializer<R>,
    /** Null for methods every host serves. */
    val requirement: HostMethodRequirement? = null,
)

/** A message's raw JSON did not turn into a typed payload. */
class HostPayloadException(val method: String, val missing: Boolean, message: String, cause: Throwable? = null) :
    Exception(message, cause)

object HostPayload {
    /** Decodes [value] as [T]; used for notifications and for responses. */
    fun <T> decode(serializer: KSerializer<T>, method: String, value: JsonElement?): T {
        if (value == null) throw HostPayloadException(method, true, "$method carried no payload")
        try {
            return HostJson.decodeFromJsonElement(serializer, value)
        } catch (error: SerializationException) {
            throw HostPayloadException(method, false, "$method payload is malformed: ${error.message}", error)
        }
    }

    /** Encodes request params into the tree an envelope carries. */
    fun <T> encode(serializer: KSerializer<T>, payload: T): JsonElement = HostJson.encodeToJsonElement(serializer, payload)
}
