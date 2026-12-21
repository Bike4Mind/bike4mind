package com.bike4mind.kit.chat

import com.bike4mind.client.models.GetClientConfigResponse200
import com.bike4mind.kit.auth.AuthSession
import java.util.concurrent.atomic.AtomicLong
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock

/**
 * Picks the model a turn is sent with: the server's default, or the closest usable text model when the account
 * cannot call it. Cached for [maxAgeMillis] within the login that fetched it.
 */
class DefaultChatModel(
    private val now: () -> Long = System::currentTimeMillis,
    private val maxAgeMillis: Long = DEFAULT_MAX_AGE_MILLIS,
) {
    private data class Entry(
        val login: AuthSession.LoginIdentity,
        val model: String,
        val expiresAt: Long,
        val generation: Long,
    )

    private val lock = Mutex()
    private val generation = AtomicLong()
    private var entry: Entry? = null

    suspend fun modelId(
        login: AuthSession.LoginIdentity,
        fetchConfig: suspend () -> GetClientConfigResponse200,
    ): String = lock.withLock {
        val startedIn = generation.get()
        entry?.takeIf { it.login === login && it.generation == startedIn && it.expiresAt > now() }
            ?.let { return it.model }
        val model = pick(fetchConfig())
        if (generation.get() == startedIn) entry = Entry(login, model, now() + maxAgeMillis, startedIn)
        model
    }

    /** Invalidate cached results, including a fetch already under way. */
    fun invalidate() {
        generation.incrementAndGet()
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
