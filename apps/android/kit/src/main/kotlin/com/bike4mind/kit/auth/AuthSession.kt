package com.bike4mind.kit.auth

import com.bike4mind.kit.networking.ApiException
import com.bike4mind.kit.networking.BearerTokens
import java.util.concurrent.atomic.AtomicBoolean
import kotlin.coroutines.cancellation.CancellationException
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock

/** A signed-out session the server has not confirmed revoked yet, kept only to finish that revocation. */
data class PendingRevocation(val baseUrl: String, val refreshToken: String, val createdAtMillis: Long) {
    companion object {
        /** The server's refresh-session lifetime (`DEFAULT_REFRESH_TTL_MS` in b4m-core/services authSessionService). */
        const val MAX_AGE_MILLIS = 30L * 24 * 60 * 60 * 1000
        const val MAX_COUNT = 10

        /** Drops entries past the refresh lifetime and keeps only the newest [MAX_COUNT]. */
        fun bounded(revocations: List<PendingRevocation>, nowMillis: Long): List<PendingRevocation> =
            revocations.filter { nowMillis - it.createdAtMillis < MAX_AGE_MILLIS }.takeLast(MAX_COUNT)
    }
}

/** Persists the token pair. The app's implementation encrypts it with an Android Keystore key. */
interface TokenStore {
    suspend fun load(): Tokens?
    suspend fun save(tokens: Tokens)
    suspend fun clear()
    suspend fun loadPendingRevocations(): List<PendingRevocation>
    /** An empty list deletes the stored item. */
    suspend fun savePendingRevocations(revocations: List<PendingRevocation>)
}

/**
 * The signed-in state and the one place tokens change. Concurrent 401s share a single refresh: callers that
 * arrive while one runs wait for it and reuse its result instead of spending the refresh token twice.
 */
class AuthSession(
    private val api: AuthApi,
    private val store: TokenStore,
    private val nowMillis: () -> Long = System::currentTimeMillis,
) : BearerTokens {
    class LoginIdentity internal constructor()

    private data class Login(val credentials: Tokens, val identity: LoginIdentity = LoginIdentity())

    private val login = MutableStateFlow<Login?>(null)
    private val refreshLock = Mutex()
    private val revocationLock = Mutex()
    private val retrying = AtomicBoolean(false)
    private val signedIn = MutableStateFlow(false)

    val isSignedIn: StateFlow<Boolean> = signedIn.asStateFlow()

    suspend fun restore() = refreshLock.withLock {
        val saved = store.load()
        if (saved != login.value?.credentials) set(saved?.let { Login(it) })
    }

    override fun accessToken(): String? = login.value?.credentials?.accessToken

    /** Allows a multi-request operation to use fresh tokens only for the login that started it. */
    fun captureLogin(): CapturedLogin? = login.value?.let { CapturedLogin(it.identity) }

    inner class CapturedLogin internal constructor(val identity: LoginIdentity) : BearerTokens {
        fun isCurrent(): Boolean = login.value?.identity === identity

        override fun accessToken(): String =
            login.value?.takeIf { it.identity === identity }?.credentials?.accessToken ?: throw ApiException(401)

        override suspend fun refreshAfterUnauthorized(rejectedAccessToken: String?): String? =
            refreshFor(rejectedAccessToken, identity)
    }

    suspend fun complete(
        code: String,
        request: AuthorizationRequest,
        deviceName: String?,
        beforeEstablishingLogin: (suspend () -> Unit)? = null,
    ) {
        val granted = api.exchange(code, request, deviceName)
        refreshLock.withLock {
            val current = login.value
            if (beforeEstablishingLogin != null) {
                if (current != null && api.confirmsSameAccount(current.credentials, granted)) {
                    store.save(granted)
                    set(current.copy(credentials = granted))
                    return@withLock
                }
                // Stop in-flight work before clearing the queue and publishing the new credentials.
                set(null)
                store.clear()
                beforeEstablishingLogin()
            }
            store.save(granted)
            set(Login(granted))
        }
    }

    /**
     * Called after a 401 that was sent with [rejectedAccessToken]. Returns the access token to retry with,
     * or null when the session is over (the user is signed out).
     */
    override suspend fun refreshAfterUnauthorized(rejectedAccessToken: String?): String? = refreshFor(rejectedAccessToken)

    private suspend fun refreshFor(rejectedAccessToken: String?, identity: LoginIdentity? = null): String? = refreshLock.withLock {
        val current = login.value ?: return null
        if (identity != null && current.identity !== identity) return null
        if (current.credentials.accessToken != rejectedAccessToken) return current.credentials.accessToken
        try {
            val refreshed = api.refresh(current.credentials.refreshToken)
            store.save(refreshed)
            set(current.copy(credentials = refreshed))
            refreshed.accessToken
        } catch (rejected: AuthException.Rejected) {
            signOutLocally()
            null
        }
    }

    /**
     * Ends the session locally whatever the server answers. A revocation that fails (offline, server error) is
     * kept and finished by [retryPendingRevocations], so the server ends the session, and the push tokens bound to
     * it, once it is reachable again.
     */
    suspend fun signOut() {
        val current = login.value
        if (current != null && !tryLogout(current.credentials.accessToken)) {
            revocationLock.withLock {
                store.savePendingRevocations(
                    PendingRevocation.bounded(
                        store.loadPendingRevocations() +
                            PendingRevocation(api.baseUrl, current.credentials.refreshToken, nowMillis()),
                        nowMillis(),
                    ),
                )
            }
        }
        refreshLock.withLock {
            if (login.value?.identity === current?.identity) signOutLocally()
        }
    }

    /** Ends a login the server has already closed, or that belongs to a server the app is leaving. */
    suspend fun clearLogin() = refreshLock.withLock { signOutLocally() }

    /** Finishes revocations an earlier sign-out on this server could not complete. Call at launch and on foreground. */
    suspend fun retryPendingRevocations() {
        if (!retrying.compareAndSet(false, true)) return
        try {
            val mine = revocationLock.withLock { store.loadPendingRevocations() }.filter { it.baseUrl == api.baseUrl }
            if (mine.isEmpty()) return
            // The network calls run outside the lock so a sign-out never waits on a slow retry.
            val stillPending = PendingRevocation.bounded(mine, nowMillis()).mapNotNull { revoke(it) }
            revocationLock.withLock {
                store.savePendingRevocations(
                    PendingRevocation.bounded(
                        store.loadPendingRevocations().filterNot { it in mine } + stillPending,
                        nowMillis(),
                    ),
                )
            }
        } finally {
            retrying.set(false)
        }
    }

    /** Null once the server no longer holds the session; otherwise what to retry with next time. */
    private suspend fun revoke(pending: PendingRevocation): PendingRevocation? {
        var current = pending
        return try {
            val refreshed = api.refresh(pending.refreshToken)
            current = pending.copy(refreshToken = refreshed.refreshToken)
            api.logout(refreshed.accessToken)
            null
        } catch (ended: AuthException.Rejected) {
            null
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (failed: Exception) {
            current
        }
    }

    private suspend fun tryLogout(accessToken: String): Boolean = try {
        api.logout(accessToken)
        true
    } catch (cancelled: CancellationException) {
        throw cancelled
    } catch (failed: Exception) {
        false
    }

    private suspend fun signOutLocally() {
        store.clear()
        set(null)
    }

    private fun set(value: Login?) {
        login.value = value
        signedIn.value = value != null
    }
}
