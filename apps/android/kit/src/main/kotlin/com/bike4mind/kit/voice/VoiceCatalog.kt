package com.bike4mind.kit.voice

import java.net.URI
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Job
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.Serializable

/** Whose voice selection is being read: a selection made on one account or server never carries to another. */
data class VoiceAccount(val userId: String, val host: String) {
    companion object {
        fun of(userId: String, baseUrl: String): VoiceAccount =
            VoiceAccount(userId, runCatching { URI(baseUrl).host }.getOrNull()?.lowercase() ?: baseUrl)
    }
}

@Serializable
data class VoiceSelection(val id: String, val name: String)

/**
 * The premium voice picked on this device. Kept on the device only: the server's `preferredVoice` is the web
 * app's setting and may name a voice from another provider.
 */
interface VoiceSelectionStore {
    fun selection(account: VoiceAccount): VoiceSelection?

    fun setSelection(selection: VoiceSelection?, account: VoiceAccount)
}

class MemoryVoiceSelectionStore : VoiceSelectionStore {
    private val picks = mutableMapOf<VoiceAccount, VoiceSelection>()

    override fun selection(account: VoiceAccount): VoiceSelection? = picks[account]

    override fun setSelection(selection: VoiceSelection?, account: VoiceAccount) {
        if (selection == null) picks.remove(account) else picks[account] = selection
    }
}

/**
 * The deployment's premium voice catalog and this device's pick from it. Nothing here ever surfaces an
 * error: a switched-off, unconfigured or unreachable catalog only means replies use on-device speech.
 * Twin of apps/ios B4MKit/Voice/VoiceCatalog.swift (VoiceCatalogModel). Call it from one thread (the app's main
 * thread, a test's single dispatcher); [load] runs in [scope] so a caller that gives up does not cancel it.
 */
class VoiceCatalog(
    private val wire: VoiceApi,
    /** `features.voice_sessions` from client-config; the app reads it through the generated AccountApi. */
    private val voiceSessionsEnabled: suspend () -> Boolean,
    private val store: VoiceSelectionStore,
    private val scope: CoroutineScope,
    private val currentAccount: suspend () -> VoiceAccount?,
    private val premiumVoiceWaitMs: Long = 3_000,
) {
    sealed interface State {
        data object Idle : State
        data object Loading : State

        /** The deployment has premium voices switched off or unconfigured. Settings hides the voice row. */
        data object Unavailable : State
        data class Loaded(val voices: List<VoiceOption>) : State
        data class Failed(val failure: Failure) : State
    }

    enum class Failure { OFFLINE, SERVER }

    private val mutableState = MutableStateFlow<State>(State.Idle)
    val state: StateFlow<State> = mutableState.asStateFlow()

    private val mutableSelection = MutableStateFlow<VoiceSelection?>(null)
    val selection: StateFlow<VoiceSelection?> = mutableSelection.asStateFlow()

    private var account: VoiceAccount? = null

    /** The last flag reading and catalog this app session saw; a later failed load keeps them. */
    private var flagEnabled: Boolean? = null
    private var lastCatalog: List<VoiceOption>? = null
    private var inFlight: Job? = null

    /** Bumped by [reset], so a load that lands after sign-out is dropped. */
    private var generation = 0

    /**
     * Whether Settings offers the voice picker: the deployment has premium voices on, even if the last catalog
     * fetch failed. Stays true through a refetch so the row does not flicker.
     */
    val offersVoices: Boolean get() = flagEnabled == true && mutableState.value != State.Unavailable

    /** Fetches the flag and the catalog. Concurrent callers share one fetch. */
    suspend fun load() {
        inFlight?.let { return it.join() }
        val started = generation
        // Lazy so [inFlight] is set before the body can run and clear it, even on an immediate dispatcher.
        val job = scope.launch(start = CoroutineStart.LAZY) {
            try {
                performLoad(started)
            } finally {
                if (started == generation) inFlight = null
            }
        }
        inFlight = job
        job.start()
        job.join()
    }

    /** Picks a premium voice for this account, or null for on-device speech. */
    fun select(voice: VoiceOption?) {
        val picked = voice?.let { VoiceSelection(it.id, it.name) }
        mutableSelection.value = picked
        account?.let { store.setSelection(picked, it) }
    }

    /**
     * The voice id replies should be spoken in, or null for on-device speech. With no stored pick it answers
     * without the network. Otherwise it loads the catalog (or joins a running load) for at most the wait; past
     * that the conversation starts on-device and the load finishes in the background.
     */
    suspend fun premiumVoice(): String? {
        val flagUnread = mutableState.value is State.Failed && flagEnabled == null
        val current = mutableState.value
        if (current == State.Idle || current == State.Loading || flagUnread) {
            val who = currentAccount() ?: return null
            if (store.selection(who) == null) return null
            if (!loadFinished()) return null
        }
        val picked = mutableSelection.value
        if (flagEnabled != true || picked == null) return null
        return when (mutableState.value) {
            is State.Loaded, is State.Failed -> {
                // A failed refresh keeps the last catalog; with none seen yet the speaker's own fallback covers a bad id.
                val inCatalog = lastCatalog?.any { it.id == picked.id } ?: true
                if (inCatalog) picked.id else null
            }
            State.Idle, State.Loading, State.Unavailable -> null
        }
    }

    /**
     * Drops the cached catalog and in-memory pick (sign-out, session expiry or server switch). Stored picks stay:
     * they are keyed per account and server, so the next account never reads them and the same one gets its pick back.
     */
    fun reset() {
        generation += 1
        inFlight?.cancel()
        inFlight = null
        mutableState.value = State.Idle
        mutableSelection.value = null
        account = null
        flagEnabled = null
        lastCatalog = null
    }

    /** Whether the load finished within the wait; a timed-out load keeps running in [scope]. */
    private suspend fun loadFinished(): Boolean = withTimeoutOrNull(premiumVoiceWaitMs) { load(); true } ?: false

    private suspend fun performLoad(started: Int) {
        mutableState.value = State.Loading
        val resolved = currentAccount()
        if (started != generation) return
        account = resolved
        mutableSelection.value = resolved?.let { store.selection(it) }

        val outcome: State = try {
            val enabled = voiceSessionsEnabled()
            if (started != generation) return
            flagEnabled = enabled
            if (enabled) {
                val voices = wire.listVoices()
                if (started != generation) return
                lastCatalog = voices
                State.Loaded(voices)
            } else {
                State.Unavailable
            }
        } catch (e: CancellationException) {
            if (started == generation) mutableState.value = State.Idle
            throw e
        } catch (_: VoiceWireException.Unavailable) {
            State.Unavailable
        } catch (_: VoiceWireException.Offline) {
            State.Failed(Failure.OFFLINE)
        } catch (_: java.io.IOException) {
            State.Failed(Failure.OFFLINE)
        } catch (_: Exception) {
            State.Failed(Failure.SERVER)
        }
        if (started != generation) return
        mutableState.value = outcome
        pruneSelection()
    }

    /** A voice removed from the workspace is forgotten, so replies go back to on-device speech. */
    private fun pruneSelection() {
        val loaded = mutableState.value as? State.Loaded ?: return
        val current = mutableSelection.value ?: return
        if (loaded.voices.none { it.id == current.id }) select(null)
    }
}
