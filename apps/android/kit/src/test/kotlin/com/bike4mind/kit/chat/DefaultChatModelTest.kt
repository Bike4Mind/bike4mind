package com.bike4mind.kit.chat

import com.bike4mind.client.models.GetClientConfigResponse200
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
    private var user: String? = "u1"
    private var clock = 0L
    private var fetches = 0
    private var beforeAnswer: suspend () -> Unit = {}
    private var failure: Exception? = null

    private val model = DefaultChatModel(
        fetchConfig = {
            fetches++
            failure?.let { throw it }
            val answer = config
            beforeAnswer()
            answer
        },
        resolveUserId = { user },
        now = { clock },
    )

    private suspend fun pick(config: GetClientConfigResponse200): String = DefaultChatModel({ config }, { null }).modelId()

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
        assertEquals("default", model.modelId())
        clock = 5 * 60 * 1000L - 1
        model.modelId()
        assertEquals(1, fetches)

        clock = 5 * 60 * 1000L
        model.modelId()
        assertEquals(2, fetches)
    }

    @Test
    fun anotherAccountDoesNotSeeTheCachedAnswer() = runTest {
        model.modelId()
        user = "u2"
        config = chatConfig("second", listOf("second"))

        assertEquals("second", model.modelId())
        assertEquals(2, fetches)
    }

    @Test
    fun anUnknownAccountIsNeverCached() = runTest {
        user = null

        model.modelId()
        model.modelId()

        assertEquals(2, fetches)
    }

    @Test
    fun invalidateDropsTheCachedAnswer() = runTest {
        model.modelId()
        model.invalidate()
        model.modelId()

        assertEquals(2, fetches)
    }

    @Test
    fun anAnswerFetchedAcrossAnInvalidateIsNotCached() = runTest {
        beforeAnswer = { model.invalidate() }
        model.modelId()
        beforeAnswer = {}

        model.modelId()
        model.modelId()

        assertEquals(2, fetches)
    }

    @Test
    fun anAccountSwitchDuringTheFetchFetchesAgainForTheNewAccount() = runTest {
        var first = true
        beforeAnswer = {
            if (first) {
                first = false
                user = "u2"
                config = chatConfig("second", listOf("second"))
            }
        }

        assertEquals("second", model.modelId())
        assertEquals(2, fetches)
        model.modelId()
        assertEquals(2, fetches)
    }

    @Test
    fun theFirstAnswerIsNotFiledUnderTheOldAccountAfterASwitch() = runTest {
        var first = true
        beforeAnswer = {
            if (first) {
                first = false
                user = "u2"
            }
        }
        model.modelId()
        user = "u1"
        fetches = 0

        model.modelId()

        assertEquals(1, fetches)
    }

    @Test
    fun aFetchFailurePropagatesAndCachesNothing() = runTest {
        failure = IOException("offline")
        assertFailsWith<IOException> { model.modelId() }
        failure = null

        assertEquals("default", model.modelId())
        assertEquals(2, fetches)
    }

    @Test
    fun concurrentCallsShareOneFetch() = runTest {
        val gate = CompletableDeferred<Unit>()
        beforeAnswer = { gate.await() }
        val first = async { model.modelId() }
        val second = async { model.modelId() }
        runCurrent()
        gate.complete(Unit)

        assertEquals(listOf("default", "default"), listOf(first.await(), second.await()))
        assertEquals(1, fetches)
    }
}
