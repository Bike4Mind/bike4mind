package com.bike4mind.kit.voice

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Deferred
import kotlinx.coroutines.async
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive

/**
 * Speaks reply chunks in a premium server voice, falling back to [fallback] (on-device speech) on any failure.
 * The first failure latches: the rest of the conversation stays on the fallback, so the voice never flips back
 * and forth and no later chunk waits on a call that is likely to fail too. Nothing is surfaced to the user.
 * Twin of apps/ios B4MKit/Voice/ServerSpeechSpeaker.swift. Not thread-safe by design: every call must come from
 * one thread (the app uses Dispatchers.Main, tests a single test dispatcher), so state needs no locks.
 */
class ServerSpeechSpeaker(
    private val wire: VoiceApi,
    private val voiceId: String,
    private val fallback: SpeechSpeaking,
    private val player: AudioClipPlaying,
    private val scope: CoroutineScope,
) : SpeechSpeaking, SpeechPrefetching {
    var isDegraded = false
        private set

    private class Prefetch(val text: String, val clip: Deferred<Result<ByteArray>>)

    private val prefetched = mutableListOf<Prefetch>()
    private val queued = mutableListOf<String>()
    private var current: Deferred<Result<ByteArray>>? = null

    /** Bumped by [stop], so a clip that arrives after it is never played. */
    private var generation = 0

    override fun prepare(text: String) {
        if (isDegraded || prefetched.any { it.text == text } || text in queued) return
        queued.add(text)
        refill()
    }

    override suspend fun speak(text: String) {
        if (isDegraded) return fallback.speak(text)
        val started = generation
        val index = prefetched.indexOfFirst { it.text == text }
        val clip = if (index >= 0) {
            prefetched.removeAt(index).clip
        } else {
            queued.removeAll { it == text }
            fetch(text)
        }
        current = clip
        refill()
        try {
            val data = clip.await().getOrThrow()
            if (started != generation) return
            player.play(data)
        } catch (e: CancellationException) {
            // stop() cancelled the fetch: not a failure, and nothing to speak. A cancelled caller still unwinds.
            currentCoroutineContext().ensureActive()
            return
        } catch (_: Exception) {
            if (started != generation) return
            degrade()
            fallback.speak(text)
        }
    }

    override suspend fun stop() {
        generation += 1
        cancelFetches()
        player.stop()
        fallback.stop()
    }

    /** Failures travel as a [Result]: a failed child would otherwise cancel [scope], and an unawaited one would go unreported. */
    private fun fetch(text: String): Deferred<Result<ByteArray>> = scope.async {
        try {
            Result.success(wire.synthesizeSpeech(text, voiceId))
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            Result.failure(e)
        }
    }

    private fun refill() {
        while (prefetched.size < PREFETCH_LIMIT && queued.isNotEmpty()) {
            val text = queued.removeAt(0)
            prefetched.add(Prefetch(text, fetch(text)))
        }
    }

    private fun degrade() {
        isDegraded = true
        cancelFetches()
    }

    private fun cancelFetches() {
        current?.cancel()
        current = null
        prefetched.forEach { it.clip.cancel() }
        prefetched.clear()
        queued.clear()
    }

    companion object {
        /** At most this many clips are fetched ahead of the one playing; later chunks wait their turn in `queued`. */
        const val PREFETCH_LIMIT = 2
    }
}
