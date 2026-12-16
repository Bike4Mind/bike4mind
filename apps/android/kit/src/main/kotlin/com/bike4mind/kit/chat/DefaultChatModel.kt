package com.bike4mind.kit.chat

import com.bike4mind.client.models.GetClientConfigResponse200
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock

/**
 * Picks the model a turn is sent with: the server's default, or the closest usable text model when the account
 * cannot call it. Cached per account for [maxAgeMillis]. Twin of apps/ios Chat/DefaultChatModel.swift.
 */
class DefaultChatModel(
    private val fetchConfig: suspend () -> GetClientConfigResponse200,
    private val resolveUserId: suspend () -> String?,
    private val now: () -> Long = System::currentTimeMillis,
    private val maxAgeMillis: Long = DEFAULT_MAX_AGE_MILLIS,
) {
    private data class Entry(val userId: String, val model: String, val expiresAt: Long)

    private val lock = Mutex()
    @Volatile private var entry: Entry? = null

    // Bumped by invalidate() so a fetch already running cannot put its answer back.
    @Volatile private var generation = 0

    suspend fun modelId(): String = lock.withLock {
        var model = ""
        // A second pass only when the account changed during the fetch, so the new account gets its own model.
        repeat(2) {
            val userId = resolveUserId()
            entry?.takeIf { it.userId == userId && it.expiresAt > now() }?.let { return it.model }
            val startedIn = generation
            model = pick(fetchConfig())
            val answeredFor = resolveUserId()
            if (answeredFor != null && answeredFor == userId && generation == startedIn) {
                entry = Entry(answeredFor, model, now() + maxAgeMillis)
            }
            if (answeredFor == userId) return model
        }
        model
    }

    /** Forgets the cached model, e.g. after the server refused it or the session ended. */
    fun invalidate() {
        generation++
        entry = null
    }

    private fun pick(config: GetClientConfigResponse200): String {
        val models = config.models
        val text = models.available.filter { it.type == "text" && !isLikelyEmbeddingModel(it.id) }.map { it.id }
        // The server runs a retired default on its successor, so that one still goes out as is.
        val retired = config.catalog?.supersededModels.orEmpty().any { it.id == models.defaultId }
        if (retired || models.defaultId in text) return models.defaultId
        // With nothing usable the default still goes out, so the server gives the refusal.
        return models.recommendedIds.firstOrNull { it in text } ?: text.firstOrNull() ?: models.defaultId
    }

    companion object {
        const val DEFAULT_MAX_AGE_MILLIS = 5 * 60 * 1000L

        // Local embedding models are listed as text but answer a chat with nothing. Keep in sync with
        // isLikelyEmbeddingModel in packages/server-utils/src/utils/chatCompletionDefaults.ts.
        private fun isLikelyEmbeddingModel(id: String): Boolean {
            val lower = id.lowercase()
            return listOf("embed", "bge-", "bge:", "minilm").any { it in lower }
        }
    }
}
