package com.bike4mind.kit.chat

import com.bike4mind.client.models.GetClientConfigResponse200
import com.bike4mind.kit.auth.AuthSession
import java.io.IOException
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.async
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest

@OptIn(ExperimentalCoroutinesApi::class)
class DefaultChatModelTest {
    private var config = chatConfig("default", listOf("default"))
    private val login = AuthSession.LoginIdentity()
    private var clock = 0L
    private var fetches = 0
    private var beforeAnswer: suspend () -> Unit = {}
    private var failure: Exception? = null

    private val model = DefaultChatModel(now = { clock })

    private suspend fun resolve(loginIdentity: AuthSession.LoginIdentity = login) = model.modelId(loginIdentity) {
        fetches++
        failure?.let { throw it }
        val answer = config
        beforeAnswer()
        answer
    }

    private suspend fun pick(config: GetClientConfigResponse200): String = DefaultChatModel().modelId(login) { config }

    @Test
    fun theDefaultIsUsedWhenItIsAnAvailableTextModel() = runTest {
        assertEquals("default", pick(chatConfig("default", listOf("other", "default"), recommended = listOf("other"))))
    }

    @Test
    fun aRetiredDefaultIsUsedAsIs() = runTest {
        assertEquals("old", pick(chatConfig("old", listOf("new"), recommended = listOf("new"), superseded = listOf("old"))))
    }

    @Test
    fun aDefaultThatIsNotAvailableFallsToTheFirstRecommendedTextModel() = runTest {
        val config = chatConfig("locked", listOf("a", "b@image", "c"), recommended = listOf("b", "gone", "c"))
        assertEquals("c", pick(config))
    }

    @Test
    fun withNoUsableRecommendationTheFirstTextModelIsUsed() = runTest {
        assertEquals("a", pick(chatConfig("locked", listOf("img@image", "a", "b"), recommended = listOf("img"))))
    }

    @Test
    fun withNothingUsableTheDefaultStillGoesOut() = runTest {
        assertEquals("locked", pick(chatConfig("locked", listOf("img@image"))))
    }

    @Test
    fun embeddingModelsAreNeverPicked() = runTest {
        val ids = listOf("nomic-embed-text", "BAAI/bge-small", "bge:large", "all-MiniLM", "real")
        assertEquals("real", pick(chatConfig("locked", ids, recommended = ids.take(4))))
        assertEquals("locked", pick(chatConfig("locked", ids.take(4))))
    }

    @Test
    fun anEmbeddingDefaultIsReplaced() = runTest {
        assertEquals("real", pick(chatConfig("nomic-embed-text", listOf("nomic-embed-text", "real"))))
    }

    @Test
    fun theAnswerIsCachedForFiveMinutes() = runTest {
        assertEquals("default", resolve())
        clock = 5 * 60 * 1000L - 1
        resolve()
        assertEquals(1, fetches)

        clock = 5 * 60 * 1000L
        resolve()
        assertEquals(2, fetches)
    }

    @Test
    fun anotherLoginDoesNotSeeTheCachedAnswer() = runTest {
        resolve()
        val nextLogin = AuthSession.LoginIdentity()
        config = chatConfig("second", listOf("second"))

        assertEquals("second", resolve(nextLogin))
        assertEquals("second", resolve(nextLogin))
        assertEquals(2, fetches)
    }

    @Test
    fun invalidateDropsTheCachedAnswer() = runTest {
        resolve()
        model.invalidate()
        resolve()

        assertEquals(2, fetches)
    }

    @Test
    fun anAnswerFetchedAcrossAnInvalidateIsNotCached() = runTest {
        beforeAnswer = { model.invalidate() }
        resolve()
        beforeAnswer = {}

        resolve()
        resolve()

        assertEquals(2, fetches)
    }

    @Test
    fun aFetchFailurePropagatesAndCachesNothing() = runTest {
        failure = IOException("offline")
        assertFailsWith<IOException> { resolve() }
        failure = null

        assertEquals("default", resolve())
        assertEquals(2, fetches)
    }

    @Test
    fun concurrentCallsShareOneFetch() = runTest {
        val gate = CompletableDeferred<Unit>()
        beforeAnswer = { gate.await() }
        val first = async { resolve() }
        val second = async { resolve() }
        runCurrent()
        gate.complete(Unit)

        assertEquals(listOf("default", "default"), listOf(first.await(), second.await()))
        assertEquals(1, fetches)
    }
}
