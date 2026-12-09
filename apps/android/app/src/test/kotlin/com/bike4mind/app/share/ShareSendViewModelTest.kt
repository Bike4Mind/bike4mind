package com.bike4mind.app.share

import java.io.IOException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.test.setMain
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@OptIn(ExperimentalCoroutinesApi::class)
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [36])
class ShareSendViewModelTest {
    private val dispatcher = StandardTestDispatcher()
    private var enqueues = 0
    private var queued = 0

    @Before
    fun setUp() {
        Dispatchers.setMain(dispatcher)
    }

    @After
    fun tearDown() {
        Dispatchers.resetMain()
    }

    @Test
    fun aSendQueuesOnceAndIgnoresALaterSend() = runTest(dispatcher) {
        val model = ShareSendViewModel(io = dispatcher)

        model.send({ enqueues++ }) { queued++ }
        assertEquals(SendState.Sending, model.state)
        advanceUntilIdle()
        assertEquals(SendState.Queued, model.state)

        model.send({ enqueues++ }) { queued++ }
        advanceUntilIdle()

        assertEquals(1, enqueues)
        assertEquals(1, queued)
    }

    @Test
    fun aSecondTapWhileSendingIsIgnored() = runTest(dispatcher) {
        val model = ShareSendViewModel(io = dispatcher)
        val gate = CompletableDeferred<Unit>()

        model.send({ enqueues++; gate.await() }) { queued++ }
        advanceUntilIdle()
        model.send({ enqueues++ }) { queued++ }
        gate.complete(Unit)
        advanceUntilIdle()

        assertEquals(1, enqueues)
        assertEquals(1, queued)
        assertEquals(SendState.Queued, model.state)
    }

    @Test
    fun aFailedSendDoesNotQueueAndCanBeSentAgain() = runTest(dispatcher) {
        val model = ShareSendViewModel(io = dispatcher)

        model.send({ throw IOException("unreadable") }) { queued++ }
        advanceUntilIdle()
        assertEquals(SendState.Failed, model.state)
        assertEquals(0, queued)

        model.send({ enqueues++ }) { queued++ }
        advanceUntilIdle()

        assertEquals(SendState.Queued, model.state)
        assertEquals(1, enqueues)
        assertEquals(1, queued)
    }
}
