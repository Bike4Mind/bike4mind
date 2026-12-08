package com.bike4mind.kit.auth

import com.bike4mind.kit.environment.ServerEnvironment
import io.ktor.client.HttpClient
import io.ktor.client.engine.mock.MockEngine
import io.ktor.client.engine.mock.respond
import io.ktor.http.HttpStatusCode
import java.io.IOException
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertTrue
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.test.runTest

class AuthSessionRecoveryTest {
    private val environment = ServerEnvironment.Custom("https://recovery.example.test")
    private val offline = AuthApi(environment, HttpClient(MockEngine { throw IOException("offline") }))

    private class SharedPending : TransactionalPendingRevocationStore {
        private val lock = Mutex()
        private val recovery = MutableStateFlow(PendingRevocationRecovery.Quarantined)
        override val pendingRevocationRecovery = recovery.asStateFlow()
        var pending: List<PendingRevocation> = emptyList()
        var fail = false
        override suspend fun updatePendingRevocations(
            transform: (List<PendingRevocation>) -> List<PendingRevocation>,
        ): List<PendingRevocation> = lock.withLock {
            if (fail) {
                recovery.value = PendingRevocationRecovery.RetryRequired
                throw PendingRevocationPersistenceException(IOException("Injected failure"))
            }
            transform(pending).also {
                pending = it
                recovery.value = PendingRevocationRecovery.Quarantined
            }
        }
    }

    private class Store(initial: Tokens, private val shared: SharedPending) : TokenStore,
        TransactionalPendingRevocationStore by shared {
        var tokens: Tokens? = initial
        override suspend fun load() = tokens
        override suspend fun save(tokens: Tokens) { this.tokens = tokens }
        override suspend fun clear() { tokens = null }
        override suspend fun loadPendingRevocations() = shared.updatePendingRevocations { it }
        override suspend fun savePendingRevocations(revocations: List<PendingRevocation>) {
            error("AuthSession must use the atomic transform capability")
        }
    }

    @Test
    fun anOfflineSignOutAppendsKnownObligationBeforeClearWithoutAcknowledgingUnknownCleanup() = runTest {
        val shared = SharedPending()
        val store = Store(Tokens("a1", "r1"), shared)
        val session = AuthSession(offline, store, { 123 }).apply { restore() }
        session.signOut()
        assertFalse(session.isSignedIn.value)
        assertEquals(null, store.tokens)
        assertEquals(listOf(PendingRevocation(environment.baseUrl, "r1", 123)), shared.pending)
        assertEquals(PendingRevocationRecovery.Quarantined, session.pendingRevocationRecovery.value)

        val ended = AuthApi(environment, HttpClient(MockEngine { respond("", HttpStatusCode.Unauthorized) }))
        AuthSession(ended, store, { 123 }).retryPendingRevocations()
        assertEquals(emptyList(), shared.pending)
        assertEquals(PendingRevocationRecovery.Quarantined, session.pendingRevocationRecovery.value)
    }

    @Test
    fun aFailedDurableAppendKeepsActiveCredentialsAndCanBeRetried() = runTest {
        val shared = SharedPending().apply { fail = true }
        val store = Store(Tokens("a1", "r1"), shared)
        val session = AuthSession(offline, store, { 123 }).apply { restore() }
        assertFailsWith<PendingRevocationPersistenceException> { session.signOut() }
        assertTrue(session.isSignedIn.value)
        assertEquals(Tokens("a1", "r1"), store.tokens)
        assertEquals(emptyList(), shared.pending)
        shared.fail = false
        session.signOut()
        assertFalse(session.isSignedIn.value)
        assertEquals(listOf(PendingRevocation(environment.baseUrl, "r1", 123)), shared.pending)
    }

    @Test
    fun separateSessionInstancesCannotOverwriteEachOthersQueuedRevocations() = runTest {
        val shared = SharedPending()
        val sessions = listOf("one", "two").map { id ->
            AuthSession(offline, Store(Tokens("a$id", "r$id"), shared), { 123 }).apply { restore() }
        }
        sessions.map { session -> async { session.signOut() } }.awaitAll()
        assertEquals(setOf("rone", "rtwo"), shared.pending.map { it.refreshToken }.toSet())
    }
}
