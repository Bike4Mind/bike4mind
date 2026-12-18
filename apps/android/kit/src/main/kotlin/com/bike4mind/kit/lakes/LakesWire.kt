package com.bike4mind.kit.lakes

import com.bike4mind.client.B4MClientJson
import com.bike4mind.kit.environment.ServerEnvironment
import com.bike4mind.kit.links.Route
import com.bike4mind.kit.networking.ApiException
import io.ktor.client.HttpClient
import io.ktor.client.request.get
import io.ktor.client.request.parameter
import io.ktor.client.statement.bodyAsText
import java.time.Instant
import java.time.format.DateTimeParseException
import kotlinx.serialization.KSerializer
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable

/**
 * Hand-written client for the read side of dataLakes.contract.ts: `GET /api/v1/data-lakes` (every page, capped),
 * `/{id}`, `/{id}/files` and `/{id}/files/{file_id}/download`.
 */
class LakesWire(private val environment: ServerEnvironment, private val http: HttpClient) : LakesBackend {
    override suspend fun listLakes(): List<Lake> {
        val lakes = mutableListOf<Lake>()
        val seen = mutableSetOf<String>()
        var cursor: String? = null
        repeat(MAX_LAKE_PAGES) {
            val page = get("$base/api/v1/data-lakes", WireLakePage.serializer()) {
                parameter("limit", LAKE_PAGE_SIZE)
                cursor?.let { parameter("cursor", it) }
            }
            lakes += page.data.map(WireLake::toLake)
            // A cursor seen before would loop forever; stop on it as on the last page.
            val next = page.nextCursor ?: return lakes
            if (!seen.add(next)) return lakes
            cursor = next
        }
        return lakes
    }

    override suspend fun getLake(id: String): Lake {
        requireId(id)
        return get("$base/api/v1/data-lakes/$id", WireLake.serializer()).toLake()
    }

    override suspend fun listFiles(lakeId: String, cursor: String?, limit: Int): LakeFilePage {
        requireId(lakeId)
        val page = get("$base/api/v1/data-lakes/$lakeId/files", WireFilePage.serializer()) {
            parameter("limit", limit)
            cursor?.let { parameter("cursor", it) }
        }
        return LakeFilePage(page.data.map(WireFile::toFile), page.nextCursor)
    }

    override suspend fun download(lakeId: String, fileId: String): LakeFileDownload {
        requireId(lakeId)
        requireId(fileId)
        val file = get("$base/api/v1/data-lakes/$lakeId/files/$fileId/download", WireFile.serializer())
        return LakeFileDownload(file.toFile(), file.downloadUrl, file.downloadUrlExpiresAt?.let(::instantOrNull))
    }

    private val base: String
        get() = environment.baseUrl

    // Anything that is not a plain id never reaches the URL.
    private fun requireId(id: String) {
        if (!Route.isValidId(id)) throw ApiException(404)
    }

    private suspend fun <T> get(
        url: String,
        serializer: KSerializer<T>,
        block: io.ktor.client.request.HttpRequestBuilder.() -> Unit = {},
    ): T {
        val response = http.get(url, block)
        val status = response.status.value
        val body = response.bodyAsText()
        if (status != 200) throw ApiException(status)
        return runCatching { B4MClientJson.decodeFromString(serializer, body) }.getOrNull() ?: throw UnreadableLakeReply()
    }

    private class UnreadableLakeReply : Exception("The data lake reply could not be read")

    @Serializable
    private data class WireLake(
        val id: String,
        val name: String = "",
        @SerialName("built_in") val builtIn: Boolean = false,
        @SerialName("file_count") val fileCount: Double = 0.0,
        @SerialName("total_size_bytes") val totalSizeBytes: Double = 0.0,
        @SerialName("is_public") val isPublic: Boolean = false,
        @SerialName("can_manage") val canManage: Boolean = false,
    ) {
        fun toLake() = Lake(id, name, builtIn, fileCount.toInt(), totalSizeBytes.toLong(), isPublic, canManage)
    }

    @Serializable
    private data class WireLakePage(
        val data: List<WireLake> = emptyList(),
        @SerialName("next_cursor") val nextCursor: String? = null,
    )

    @Serializable
    private data class WireFile(
        val id: String,
        @SerialName("file_name") val fileName: String = "",
        @SerialName("mime_type") val mimeType: String = "",
        @SerialName("file_size") val fileSize: Double = 0.0,
        @SerialName("moderation_status") val moderationStatus: String? = null,
        @SerialName("ingestion_status") val ingestionStatus: String? = null,
        @SerialName("created_at") val createdAt: String? = null,
        @SerialName("download_url") val downloadUrl: String? = null,
        @SerialName("download_url_expires_at") val downloadUrlExpiresAt: String? = null,
    ) {
        fun toFile() = LakeFile(id, fileName, mimeType, fileSize.toLong(), moderationStatus, ingestionStatus, createdAt?.let(::instantOrNull))
    }

    @Serializable
    private data class WireFilePage(
        val data: List<WireFile> = emptyList(),
        @SerialName("next_cursor") val nextCursor: String? = null,
    )

    private companion object {
        const val LAKE_PAGE_SIZE = 100
        const val MAX_LAKE_PAGES = 50
    }
}

private fun instantOrNull(raw: String): Instant? = try {
    Instant.parse(raw)
} catch (unparseable: DateTimeParseException) {
    null
}
