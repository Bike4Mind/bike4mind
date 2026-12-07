package com.bike4mind.kit.hostprotocol

import kotlinx.serialization.KSerializer
import kotlinx.serialization.SerializationException
import kotlinx.serialization.descriptors.SerialDescriptor
import kotlinx.serialization.descriptors.buildClassSerialDescriptor
import kotlinx.serialization.encoding.Decoder
import kotlinx.serialization.encoding.Encoder
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonDecoder
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonEncoder
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonObjectBuilder
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.serializer

/**
 * The Json every host payload is read and written with. Unknown keys are skipped (a newer host may send
 * more), and a null or default field is left out of what the phone sends. Twin of the iOS payload coders.
 */
val HostJson: Json = Json {
    ignoreUnknownKeys = true
    explicitNulls = false
    encodeDefaults = false
}

internal inline fun <reified T> JsonObject.requiredField(key: String): T {
    val element = this[key] ?: throw SerializationException("Missing required field '$key'")
    return HostJson.decodeFromJsonElement(serializer<T>(), element)
}

internal inline fun <reified T> JsonObject.optionalField(key: String): T? {
    val element = this[key]
    if (element == null || element is JsonNull) return null
    return HostJson.decodeFromJsonElement(serializer<T>(), element)
}

internal inline fun <reified T> JsonObjectBuilder.putField(key: String, value: T?) {
    if (value != null) put(key, HostJson.encodeToJsonElement(serializer<T>(), value))
}

/**
 * Reads and writes an object the schema leaves open: the listed fields are typed, every other field travels
 * in `additionalFields`, so what the host sent is never lost. Generated payload classes subclass it.
 */
abstract class OpenObjectSerializer<T : Any>(
    private val name: String,
    private val knownKeys: Set<String>,
) : KSerializer<T> {
    override val descriptor: SerialDescriptor = buildClassSerialDescriptor(name)

    protected abstract fun fromObject(obj: JsonObject): T

    protected abstract fun toObject(value: T): JsonObject

    /** The fields of [obj] the schema does not list. */
    protected fun unknownFields(obj: JsonObject): JsonObject = JsonObject(obj.filterKeys { it !in knownKeys })

    /** Adds [extra] to the object being built, except keys the schema lists (those are written typed). */
    protected fun JsonObjectBuilder.putUnknownFields(extra: JsonObject) {
        for ((key, value) in extra) if (key !in knownKeys) put(key, value)
    }

    override fun serialize(encoder: Encoder, value: T) {
        val json = encoder as? JsonEncoder ?: throw SerializationException("$name is a JSON-only type")
        json.encodeJsonElement(toObject(value))
    }

    override fun deserialize(decoder: Decoder): T {
        val json = decoder as? JsonDecoder ?: throw SerializationException("$name is a JSON-only type")
        val obj = json.decodeJsonElement() as? JsonObject ?: throw SerializationException("$name is a JSON object")
        return fromObject(obj)
    }
}

/**
 * A union of objects told apart by one string property (`kind`). The tag is written and read here, so the
 * branch classes do not carry it. A tag this client does not know fails to decode.
 */
class TaggedUnionSerializer<T : Any>(
    private val name: String,
    private val discriminator: String,
    private val branches: List<Branch<T, *>>,
) : KSerializer<T> {
    class Branch<T : Any, B>(
        val tag: String,
        val serializer: KSerializer<B>,
        val wrap: (B) -> T,
        val unwrap: (T) -> B?,
    )

    override val descriptor: SerialDescriptor = buildClassSerialDescriptor(name)

    override fun serialize(encoder: Encoder, value: T) {
        val json = encoder as? JsonEncoder ?: throw SerializationException("$name is a JSON-only type")
        for (branch in branches) {
            val encoded = encodeBranch(branch, value) ?: continue
            json.encodeJsonElement(encoded)
            return
        }
        throw SerializationException("No $name branch for $value")
    }

    private fun <B> encodeBranch(branch: Branch<T, B>, value: T): JsonObject? {
        val payload = branch.unwrap(value) ?: return null
        val fields = HostJson.encodeToJsonElement(branch.serializer, payload) as? JsonObject
            ?: throw SerializationException("$name branch ${branch.tag} is not an object")
        return JsonObject(mapOf(discriminator to JsonPrimitive(branch.tag)) + fields)
    }

    override fun deserialize(decoder: Decoder): T {
        val json = decoder as? JsonDecoder ?: throw SerializationException("$name is a JSON-only type")
        val obj = json.decodeJsonElement() as? JsonObject ?: throw SerializationException("$name is a JSON object")
        val tag = (obj[discriminator] as? JsonPrimitive)?.takeIf { it.isString }?.content
            ?: throw SerializationException("$name has no '$discriminator' tag")
        val branch = branches.firstOrNull { it.tag == tag }
            ?: throw SerializationException("Unknown $name tag '$tag'")
        return decodeBranch(branch, obj)
    }

    private fun <B> decodeBranch(branch: Branch<T, B>, obj: JsonObject): T =
        branch.wrap(HostJson.decodeFromJsonElement(branch.serializer, obj))
}
