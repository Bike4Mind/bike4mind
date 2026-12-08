package com.bike4mind.kit.auth

import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.SerializationException
import kotlinx.serialization.json.Json

/** Rewrites undated pending revocations once before the existing age limit can inspect them. */
object PendingRevocationCodec {
    @Serializable
    private data class Stored(val baseUrl: String, @SerialName("refresh") val refreshToken: String, val createdAt: Long? = null)

    private val json = Json { ignoreUnknownKeys = true }

    fun load(
        encoded: String?,
        nowMillis: Long,
        persist: (String) -> Unit,
        confirmPersisted: () -> Unit,
    ): List<PendingRevocation> {
        if (encoded == null) {
            confirmPersisted()
            return emptyList()
        }
        val content = encoded
        val stored = json.decodeFromString<List<Stored>>(content)
            .also { records ->
                if (records.any { it.baseUrl.isEmpty() || it.refreshToken.isEmpty() }) {
                    throw SerializationException("Invalid pending revocation record")
                }
            }
        val values = stored.map { PendingRevocation(it.baseUrl, it.refreshToken, it.createdAt ?: nowMillis) }
        if (stored.any { it.createdAt == null }) {
            persist(json.encodeToString(values.map { Stored(it.baseUrl, it.refreshToken, it.createdAtMillis) }))
        }
        confirmPersisted()
        return values
    }
}
