package com.bike4mind.app.voice

import android.media.MediaPlayer
import com.bike4mind.kit.voice.AudioClipPlaying
import com.bike4mind.kit.voice.VoiceSamplePlaying
import java.io.File
import java.io.IOException
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException
import kotlinx.coroutines.CancellableContinuation
import kotlinx.coroutines.suspendCancellableCoroutine

/**
 * Plays a premium voice clip (mp3 bytes, staged in [cacheDirectory]) or a voice sample (an https URL) with
 * MediaPlayer, one at a time. Main thread only.
 */
class MediaClipPlayer(private val cacheDirectory: File) : AudioClipPlaying, VoiceSamplePlaying {
    private var player: MediaPlayer? = null
    private var waiting: CancellableContinuation<Unit>? = null

    override suspend fun play(clip: ByteArray) {
        val staged = File.createTempFile("voice", ".mp3", cacheDirectory)
        try {
            staged.writeBytes(clip)
            play { setDataSource(staged.path) }
        } finally {
            staged.delete()
        }
    }

    override suspend fun play(url: String) = play { setDataSource(url) }

    override suspend fun stop() {
        release()
        waiting?.let { if (it.isActive) it.resume(Unit) }
        waiting = null
    }

    private suspend fun play(source: MediaPlayer.() -> Unit) {
        stop()
        suspendCancellableCoroutine { continuation ->
            waiting = continuation
            val created = MediaPlayer()
            player = created
            continuation.invokeOnCancellation { if (player === created) release() }
            created.setAudioAttributes(VoiceAudio.attributes)
            created.setOnCompletionListener { done(created, null) }
            created.setOnErrorListener { _, what, extra ->
                done(created, IOException("MediaPlayer error $what/$extra"))
                true
            }
            created.setOnPreparedListener { it.start() }
            try {
                created.source()
                created.prepareAsync()
            } catch (failed: Exception) {
                done(created, IOException("The clip could not be loaded", failed))
            }
        }
    }

    private fun done(owner: MediaPlayer, failure: Exception?) {
        if (player !== owner) return
        release()
        val continuation = waiting ?: return
        waiting = null
        if (!continuation.isActive) return
        if (failure == null) continuation.resume(Unit) else continuation.resumeWithException(failure)
    }

    private fun release() {
        player?.release()
        player = null
    }
}
