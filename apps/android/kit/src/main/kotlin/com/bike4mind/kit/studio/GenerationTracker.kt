package com.bike4mind.kit.studio

import com.bike4mind.kit.environment.ServerEnvironment
import com.bike4mind.kit.networking.ApiException
import java.io.File
import java.io.IOException
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Deferred
import kotlinx.coroutines.async
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.serialization.SerializationException
import kotlinx.serialization.builtins.ListSerializer
import kotlinx.serialization.json.Json

/** Remembers in-flight generations across launches. */
interface GenerationStore {
    suspend fun load(): List<GenerationHandle>

    suspend fun save(handles: List<GenerationHandle>)
}

/** One JSON file per server: job ids from one deployment mean nothing to another. */
class FileGenerationStore(
    directory: File,
    environment: ServerEnvironment,
    private val io: CoroutineDispatcher = Dispatchers.IO,
) : GenerationStore {
    private val file = File(directory, "generations-${environment.host}.json")
    private val serializer = ListSerializer(GenerationHandle.serializer())

    override suspend fun load(): List<GenerationHandle> = withContext(io) {
        if (!file.exists()) return@withContext emptyList()
        try {
            json.decodeFromString(serializer, file.readText())
        } catch (unreadable: IOException) {
            emptyList()
        } catch (unreadable: SerializationException) {
            file.delete()
            emptyList()
        } catch (unreadable: IllegalArgumentException) {
            file.delete()
            emptyList()
        }
    }

    override suspend fun save(handles: List<GenerationHandle>) = withContext(io) {
        if (handles.isEmpty()) {
            if (file.exists() && !file.delete()) throw IOException("Could not clear saved generations")
        } else {
            file.parentFile?.mkdirs()
            file.writeText(json.encodeToString(serializer, handles))
        }
        Unit
    }

    private companion object {
        val json = Json { ignoreUnknownKeys = true }
    }
}

/** One generation as Studio shows it: a placeholder tile while it runs, the outcome once it settles. */
data class TrackedGeneration(
    val handle: GenerationHandle,
    val phase: GenerationPhase = GenerationPhase.Queued,
    val resultUrl: String? = null,
    /** The saved output's Files entry, so a finished job opens in the media detail. */
    val resultFileId: String? = null,
    /** Local tracking ended; this says nothing about the remote job's outcome. */
    val trackingStopped: Boolean = false,
) {
    val id: String get() = handle.id
    val canDismiss: Boolean get() = phase.isTerminal || trackingStopped
    val isPolling: Boolean get() = !phase.isTerminal && !trackingStopped
}

/**
 * Follows every generation started from Studio until it settles, by polling on a backoff. Polling stops at a
 * terminal phase or after [POLL_WINDOW_MILLIS]. Local expiry stops tracking without inventing a remote outcome,
 * and the tile can be dismissed. Twin of apps/ios
 * B4MKit/Studio/GenerationTracker.swift, without its realtime `generation_job_updated` listener: the Android socket
 * carries chat frames only, so a tile can lag a finished job by up to one poll delay.
 */
class GenerationTracker(
    private val api: StudioApi,
    private val store: GenerationStore,
    private val scope: CoroutineScope,
    private val sleep: suspend (Long) -> Unit = { kotlinx.coroutines.delay(it) },
    private val now: () -> Long = System::currentTimeMillis,
) {
    private val mutableGenerations = MutableStateFlow<List<TrackedGeneration>>(emptyList())
    val generations: StateFlow<List<TrackedGeneration>> = mutableGenerations.asStateFlow()

    private val mutableSucceeded = MutableStateFlow(0)

    /** Bumps on every success, so the gallery can refresh when something new lands. */
    val succeededCount: StateFlow<Int> = mutableSucceeded.asStateFlow()

    private val polls = mutableMapOf<String, Job>()
    private val persistLock = Mutex()
    private var resumed = false
    private var epoch = 0L
    private var resetBarrier: Deferred<Unit>? = null

    /** Picks up generations from an earlier launch. Idempotent until [reset]. */
    fun resume() {
        synchronized(this) {
            if (resumed) return
            resumed = true
            val admittedEpoch = epoch
            val barrier = resetBarrier
            scope.launch {
                barrier?.await()
                persistLock.withLock {
                    if (!isCurrent(admittedEpoch)) return@withLock
                    val handles = store.load()
                    synchronized(this@GenerationTracker) {
                        if (epoch != admittedEpoch) return@synchronized
                        val cutoff = now() - RESUME_WINDOW_MILLIS
                        handles.filter { it.startedAt > cutoff }.forEach { trackAdmitted(it, admittedEpoch) }
                    }
                }
                persist(admittedEpoch)
            }
        }
    }

    /** A failed account clear must be reported before starting more paid work. */
    suspend fun awaitReady(): Long {
        val (admittedEpoch, barrier) = synchronized(this) { epoch to resetBarrier }
        barrier?.await()
        if (!isCurrent(admittedEpoch)) throw CancellationException("Studio session ended")
        return admittedEpoch
    }

    fun track(handle: GenerationHandle, admittedEpoch: Long) {
        synchronized(this) {
            if (epoch == admittedEpoch && resetBarrier == null) trackAdmitted(handle, admittedEpoch)
        }
    }

    /** Starts following a generation the server just accepted. */
    fun track(handle: GenerationHandle) {
        synchronized(this) {
            val admittedEpoch = epoch
            val barrier = resetBarrier
            if (barrier == null) {
                trackAdmitted(handle, admittedEpoch)
            } else {
                scope.launch {
                    barrier.await()
                    synchronized(this@GenerationTracker) {
                        if (epoch == admittedEpoch) trackAdmitted(handle, admittedEpoch)
                    }
                }
            }
        }
    }

    /** Called under the admission monitor, without suspending. */
    private fun trackAdmitted(handle: GenerationHandle, admittedEpoch: Long) {
        if (generations.value.any { it.id == handle.id }) return
        mutableGenerations.value = listOf(TrackedGeneration(handle)) + generations.value
        persistLater(admittedEpoch)
        startPolling(handle, admittedEpoch)
    }

    /** Throws when the server refuses, so the tile can say it could not cancel. */
    suspend fun cancel(id: String) {
        val (tracked, admittedEpoch) = synchronized(this) {
            (generations.value.firstOrNull { it.id == id } ?: return) to epoch
        }
        if (tracked.phase.isTerminal) return
        api.cancel(tracked.handle)
        synchronized(this) {
            if (epoch == admittedEpoch) apply(id, GenerationStatus(GenerationPhase.Cancelled))
        }
    }

    /** Removes a settled or locally stopped tile, including its resume record. */
    fun dismiss(id: String) {
        synchronized(this) {
            mutableGenerations.update { list -> list.filterNot { it.id == id && it.canDismiss } }
            persistLater(epoch)
        }
    }

    /** Publishes the admission fence before any caller can suspend during sign-out. */
    fun beginReset(): Deferred<Unit> = synchronized(this) {
        epoch++
        val resetEpoch = epoch
        val previous = resetBarrier
        resumed = false
        polls.values.forEach(Job::cancel)
        polls.clear()
        mutableGenerations.value = emptyList()
        mutableSucceeded.value = 0
        val barrier = scope.async(start = CoroutineStart.LAZY) {
            previous?.join()
            persistLock.withLock { store.save(emptyList()) }
            synchronized(this@GenerationTracker) {
                if (epoch == resetEpoch) resetBarrier = null
            }
        }
        resetBarrier = barrier
        barrier.start()
        barrier
    }

    /** The graph-owned clear survives cancellation of a screen awaiting sign-out. */
    suspend fun reset() = beginReset().await()

    private fun isCurrent(admittedEpoch: Long): Boolean = synchronized(this) { epoch == admittedEpoch }

    internal fun apply(id: String, status: GenerationStatus) {
        var settled: TrackedGeneration? = null
        mutableGenerations.update { list ->
            list.map { current ->
                if (current.id != id || current.phase.isTerminal) return@map current
                current.copy(
                    phase = status.phase,
                    trackingStopped = false,
                    resultUrl = status.resultUrl ?: current.resultUrl,
                    resultFileId = status.resultFileId ?: current.resultFileId,
                ).also { if (status.phase.isTerminal) settled = it }
            }
        }
        val done = settled ?: return
        synchronized(this) { polls.remove(id) }?.cancel()
        persistLater(epoch)
        if (done.phase == GenerationPhase.Succeeded) mutableSucceeded.update { it + 1 }
    }

    private fun forget(id: String) {
        synchronized(this) { polls.remove(id) }?.cancel()
        mutableGenerations.update { list -> list.filterNot { it.id == id } }
        persistLater(epoch)
    }

    private fun startPolling(handle: GenerationHandle, admittedEpoch: Long) {
        val job = scope.launch(start = CoroutineStart.LAZY) {
            var attempt = 0
            while (true) {
                sleep(POLL_DELAYS_MILLIS[minOf(attempt, POLL_DELAYS_MILLIS.lastIndex)])
                attempt++
                if (!pollOnce(handle, admittedEpoch)) return@launch
                if (now() - handle.startedAt >= POLL_WINDOW_MILLIS) {
                    synchronized(this@GenerationTracker) {
                        if (epoch == admittedEpoch) {
                            mutableGenerations.update { list -> list.map { if (it.id == handle.id) it.copy(trackingStopped = true) else it } }
                            polls.remove(handle.id)
                        }
                    }
                    return@launch
                }
            }
        }
        polls.put(handle.id, job)?.cancel()
        job.start()
    }

    /** One status fetch. Returns whether the generation is still running, so polling continues. */
    private suspend fun pollOnce(handle: GenerationHandle, admittedEpoch: Long): Boolean {
        try {
            val status = api.status(handle)
            synchronized(this) {
                if (epoch != admittedEpoch) return false
                apply(handle.id, status)
            }
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (gone: ApiException) {
            // Deleted, or started under another account on this device: nothing to show.
            if (gone.status == 404) {
                synchronized(this) { if (epoch == admittedEpoch) forget(handle.id) }
                return false
            }
        } catch (offline: Exception) {
            // Offline or a server hiccup: keep polling on the backoff.
        }
        return isCurrent(admittedEpoch) && generations.value.firstOrNull { it.id == handle.id }?.isPolling == true
    }

    private fun persistLater(admittedEpoch: Long) {
        scope.launch { persist(admittedEpoch) }
    }

    private suspend fun persist(admittedEpoch: Long) = persistLock.withLock {
        val handles = synchronized(this) {
            if (epoch != admittedEpoch) return@withLock
            generations.value.filterNot { it.phase.isTerminal }.map(TrackedGeneration::handle)
        }
        store.save(handles)
    }

    companion object {
        /** Delays between polls; the last one repeats. */
        val POLL_DELAYS_MILLIS = listOf(2_000L, 3_000L, 5_000L, 8_000L, 15_000L)

        /** How long after it started a generation is still polled. */
        const val POLL_WINDOW_MILLIS = 30 * 60 * 1000L

        /** A stored generation older than this is dropped on relaunch instead of resumed. */
        const val RESUME_WINDOW_MILLIS = 24 * 60 * 60 * 1000L
    }
}
