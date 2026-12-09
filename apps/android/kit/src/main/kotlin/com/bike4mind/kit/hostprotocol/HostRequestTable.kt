package com.bike4mind.kit.hostprotocol

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.json.JsonElement

/** Why a request to a host did not produce a result. */
sealed class HostRequestException(message: String) : Exception(message) {
    /** The host answered with an error. */
    class Host(val error: HostError) : HostRequestException("Host error ${error.code}: ${error.message}")

    /** No answer arrived within the request's timeout. */
    class TimedOut(val method: String) : HostRequestException("$method was not answered in time")

    /** The connection closed before an answer arrived. */
    class Closed(val method: String) : HostRequestException("The connection closed before $method was answered")
}

/**
 * The requests one connection has sent and not yet seen answered, keyed by id.
 *
 * - Ids are issued here, in order, from 1. A host's own requests carry `h:` string ids, so they never collide.
 * - [send] assigns the id and hands the request to `write` under one lock, so requests reach the transport in
 *   exactly the order [send] was called, which is the order the host sees them.
 * - A response is matched by id and resumes its caller; a timeout, a cancelled caller, a failed write and a
 *   closed connection each settle their request exactly once, and never leave an entry behind.
 *
 */
class HostRequestTable {
    private class Entry(val method: String, val result: CompletableDeferred<JsonElement>)

    private val lock = Any()
    private val entries = HashMap<HostRequestId, Entry>()
    private var lastId = 0L
    private var closed = false

    /** Test seam: runs after a response removes its entry and before it completes the caller. */
    internal var beforeComplete: () -> Unit = {}

    /** Requests still waiting for an answer. */
    val pendingCount: Int get() = synchronized(lock) { entries.size }

    /**
     * Sends a request and waits for its result.
     *
     * @param write hands the request to the transport. It must only enqueue (not suspend), so order is kept.
     * @param timeoutMs fails the request with [HostRequestException.TimedOut] after this long; null waits indefinitely.
     */
    suspend fun send(
        method: String,
        params: JsonElement? = null,
        timeoutMs: Long? = null,
        write: (HostMessage.Request) -> Unit,
    ): JsonElement {
        val (id, entry) =
            synchronized(lock) {
                if (closed) throw HostRequestException.Closed(method)
                lastId += 1
                val id = HostRequestId.Numeric(lastId)
                val entry = Entry(method, CompletableDeferred())
                entries[id] = entry
                try {
                    write(HostMessage.Request(id, method, params))
                } catch (error: Throwable) {
                    entries.remove(id)
                    throw error
                }
                id to entry
            }
        try {
            if (timeoutMs == null) return entry.result.await()
            // Null only when our own timer fires; a caller's outer timeout passes through as a cancellation.
            withTimeoutOrNull(timeoutMs) { entry.result.await() }?.let { return it }
            // Whoever else removed the entry (receive or failAll) completes it right after, so its outcome stands.
            if (take(id) == null) return entry.result.await()
            throw HostRequestException.TimedOut(method)
        } catch (error: CancellationException) {
            take(id)
            throw error
        }
    }

    /** Typed call: encodes [params], sends, and decodes the result. */
    suspend fun <P, R> call(
        method: HostMethod<P, R>,
        params: P,
        timeoutMs: Long? = null,
        write: (HostMessage.Request) -> Unit,
    ): R {
        val encoded = HostPayload.encode(method.paramsSerializer, params)
        val result = send(method.name, encoded, timeoutMs, write)
        return HostPayload.decode(method.resultSerializer, method.name, result)
    }

    /**
     * Settles the request a response answers. Returns false when no request waits under that id (a late answer
     * to a request that already timed out, or an id this table never issued), which the caller may ignore.
     */
    fun receive(message: HostMessage): Boolean =
        when (message) {
            is HostMessage.Success ->
                take(message.id)?.let { entry ->
                    beforeComplete()
                    entry.result.complete(message.result)
                } ?: false
            is HostMessage.Failure ->
                message.id?.let { take(it) }?.result?.completeExceptionally(HostRequestException.Host(message.error)) ?: false
            is HostMessage.Request, is HostMessage.Notification -> false
        }

    /**
     * Fails every waiting request because the connection closed, and empties the table. The table stays closed:
     * a later [send] fails with [HostRequestException.Closed] instead of waiting on a connection that is gone.
     */
    fun failAll() {
        val waiting =
            synchronized(lock) {
                closed = true
                entries.values.toList().also { entries.clear() }
            }
        for (entry in waiting) entry.result.completeExceptionally(HostRequestException.Closed(entry.method))
    }

    private fun take(id: HostRequestId): Entry? = synchronized(lock) { entries.remove(id) }
}
