package com.bike4mind.kit.sessions

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.launch

/**
 * One Copy/Share transcript at a time. The outcome waits in [result] until the screen calls [consume], so a
 * screen recreated mid-fetch (rotation, theme change) still acts on it instead of a dead composition's callback.
 */
class TranscriptExporter(private val scope: CoroutineScope, private val load: suspend (sessionId: String) -> TranscriptExport) {
    sealed interface Result {
        data class Ready(val text: String, val share: Boolean) : Result
        data object Failed : Result
    }

    private val _busy = MutableStateFlow(false)
    val busy: StateFlow<Boolean> = _busy
    private val _result = MutableStateFlow<Result?>(null)
    val result: StateFlow<Result?> = _result

    fun export(sessionId: String, share: Boolean) {
        if (_busy.value) return
        _busy.value = true
        scope.launch {
            try {
                val export = load(sessionId)
                _result.value = Result.Ready(TranscriptFormatter.format(export.title, export.quests, export.partial), share)
            } catch (e: CancellationException) {
                throw e
            } catch (_: Exception) {
                _result.value = Result.Failed
            } finally {
                _busy.value = false
            }
        }
    }

    fun consume(handled: Result) {
        _result.compareAndSet(handled, null)
    }
}
