package com.bike4mind.kit.studio

import com.bike4mind.kit.environment.ServerEnvironment
import com.bike4mind.kit.networking.ApiException
import java.io.File
import java.io.IOException
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CoroutineScope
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
            file.delete()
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
) {
    val id: String get() = handle.id
}

/**
 * Follows every generation started from Studio until it settles, by polling on a backoff. Polling stops at a
 * terminal phase, or after [POLL_WINDOW_MILLIS] by settling as [GenerationFailure.TimedOut], so a job the server lost
 * cannot poll or spin forever and its tile can be dismissed. Twin of apps/ios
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

    /** Picks up generations from an earlier launch. Idempotent until [reset]. */
    fun resume() {
        synchronized(this) {
            if (resumed) return
            resumed = true
        }
        scope.launch {
            val cutoff = now() - RESUME_WINDOW_MILLIS
            store.load().filter { it.startedAt > cutoff }.forEach(::track)
            persist()
        }
    }

    /** Starts following a generation the server just accepted. */
    fun track(handle: GenerationHandle) {
        var added = false
        mutableGenerations.update { list ->
            if (list.any { it.id == handle.id }) list else listOf(TrackedGeneration(handle)) + list.also { added = true }
        }
        if (!added) return
        persistLater()
        startPolling(handle)
    }

    /** Throws when the server refuses, so the tile can say it could not cancel. */
    suspend fun cancel(id: String) {
        val tracked = generations.value.firstOrNull { it.id == id } ?: return
        if (tracked.phase.isTerminal) return
        api.cancel(tracked.handle)
        apply(id, GenerationStatus(GenerationPhase.Cancelled))
    }

    /** Removes a settled generation's tile. */
    fun dismiss(id: String) {
        mutableGenerations.update { list -> list.filterNot { it.id == id && it.phase.isTerminal } }
    }

    /** Forgets everything, including what would resume on the next launch. For sign-out. */
    suspend fun reset() {
        synchronized(this) {
            resumed = false
            polls.values.forEach(Job::cancel)
            polls.clear()
        }
        mutableGenerations.value = emptyList()
        persist()
    }

    internal fun apply(id: String, status: GenerationStatus) {
        var settled: TrackedGeneration? = null
        mutableGenerations.update { list ->
            list.map { current ->
                if (current.id != id || current.phase.isTerminal) return@map current
                current.copy(
                    phase = status.phase,
                    resultUrl = status.resultUrl ?: current.resultUrl,
                    resultFileId = status.resultFileId ?: current.resultFileId,
                ).also { if (status.phase.isTerminal) settled = it }
            }
        }
        val done = settled ?: return
        synchronized(this) { polls.remove(id) }?.cancel()
        persistLater()
        if (done.phase == GenerationPhase.Succeeded) mutableSucceeded.update { it + 1 }
    }

    private fun forget(id: String) {
        synchronized(this) { polls.remove(id) }?.cancel()
        mutableGenerations.update { list -> list.filterNot { it.id == id } }
        persistLater()
    }

    private fun startPolling(handle: GenerationHandle) {
        val job = scope.launch {
            var attempt = 0
            while (true) {
                sleep(POLL_DELAYS_MILLIS[minOf(attempt, POLL_DELAYS_MILLIS.lastIndex)])
                attempt++
                if (!pollOnce(handle)) return@launch
                // Polled at least once first, so a job resumed after the window still gets its outcome.
                if (now() - handle.startedAt >= POLL_WINDOW_MILLIS) {
                    apply(handle.id, GenerationStatus(GenerationPhase.Failed(GenerationFailure.TimedOut)))
                    return@launch
                }
            }
        }
        synchronized(this) { polls.put(handle.id, job) }?.cancel()
    }

    /** One status fetch. Returns whether the generation is still running, so polling continues. */
    private suspend fun pollOnce(handle: GenerationHandle): Boolean {
        try {
            apply(handle.id, api.status(handle))
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (gone: ApiException) {
            // Deleted, or started under another account on this device: nothing to show.
            if (gone.status == 404) {
                forget(handle.id)
                return false
            }
        } catch (offline: Exception) {
            // Offline or a server hiccup: keep polling on the backoff.
        }
        return generations.value.firstOrNull { it.id == handle.id }?.phase?.isTerminal == false
    }

    private fun persistLater() {
        scope.launch { persist() }
    }

    private suspend fun persist() = persistLock.withLock {
        store.save(generations.value.filterNot { it.phase.isTerminal }.map(TrackedGeneration::handle))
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
