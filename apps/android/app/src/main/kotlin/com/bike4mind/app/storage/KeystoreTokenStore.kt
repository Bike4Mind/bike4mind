package com.bike4mind.app.storage

import android.content.Context
import android.content.SharedPreferences
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import androidx.core.content.edit
import com.bike4mind.kit.auth.PendingRevocation
import com.bike4mind.kit.auth.PendingRevocationCodec
import com.bike4mind.kit.auth.PendingRevocationPersistenceException
import com.bike4mind.kit.auth.PendingRevocationRecovery
import com.bike4mind.kit.auth.TokenStore
import com.bike4mind.kit.auth.Tokens
import com.bike4mind.kit.auth.TransactionalPendingRevocationStore
import java.io.IOException
import java.security.KeyStore
import java.security.KeyStoreException
import java.security.MessageDigest
import javax.crypto.BadPaddingException
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.withContext
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.serialization.SerializationException
import org.json.JSONArray
import org.json.JSONObject

/** The crypto boundary is injected only in app tests; production always uses the existing Keystore alias. */
internal interface TokenBlobCipher {
    fun encrypt(plain: String): String
    fun decrypt(encoded: String): String
}

internal class CorruptTokenBlobException(cause: Throwable? = null) : IOException("Invalid encrypted token data", cause)

class KeystoreTokenStore internal constructor(
    private val prefs: SharedPreferences,
    private val cipher: TokenBlobCipher,
    private val nowMillis: () -> Long,
) : TokenStore, TransactionalPendingRevocationStore {
    constructor(context: Context, nowMillis: () -> Long = System::currentTimeMillis) : this(
        context.getSharedPreferences("b4m.tokens", Context.MODE_PRIVATE), AndroidTokenBlobCipher(), nowMillis,
    )

    private val recovery = MutableStateFlow(storedRecovery())
    override val pendingRevocationRecovery = recovery.asStateFlow()

    override suspend fun load(): Tokens? = withContext(Dispatchers.IO) {
        pendingStorageLock.withLock {
            try {
                val value = prefs.getString(BLOB, null)?.let { decodeTokens(cipher.decrypt(it)) }
                // A prior failed save/clear can have changed memory before its disk write failed.
                if (!prefs.edit().commit()) throw IOException("Token persistence could not be confirmed")
                recovery.value = storedRecovery()
                value
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (failed: Exception) {
                throw persistenceFailure(failed)
            }
        }
    }

    override suspend fun save(tokens: Tokens) = withContext(Dispatchers.IO) {
        pendingStorageLock.withLock {
            try {
                requireReadableActiveBlob()
                val encoded = cipher.encrypt(JSONObject().put(ACCESS, tokens.accessToken).put(REFRESH, tokens.refreshToken).toString())
                val editor = prefs.edit()
                editor.putString(BLOB, encoded)
                if (!editor.commit()) throw IOException("Token save failed")
                recovery.value = storedRecovery()
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (failed: Exception) {
                throw persistenceFailure(failed)
            }
        }
    }

    override suspend fun clear() = withContext(Dispatchers.IO) {
        pendingStorageLock.withLock {
            try {
                requireReadableActiveBlob()
                val editor = prefs.edit()
                editor.remove(BLOB)
                if (!editor.commit()) throw IOException("Token clear failed")
                recovery.value = storedRecovery()
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (failed: Exception) {
                throw persistenceFailure(failed)
            }
        }
    }

    private fun decodeTokens(plain: String): Tokens =
        JSONObject(plain).let { Tokens(it.getString(ACCESS), it.getString(REFRESH)) }

    /** Unknown active identity keeps its credentials and captures inactive; it cannot be replaced or cleared. */
    private fun requireReadableActiveBlob() {
        prefs.getString(BLOB, null)?.let { decodeTokens(cipher.decrypt(it)) }
    }

    private fun preserve(editor: SharedPreferences.Editor, prefix: String, raw: String) {
        val name = quarantineKey(raw, prefix)
        val previous = prefs.getString(name, null)
        if (previous != null && previous != raw) throw IOException("Quarantine key collision")
        editor.putString(name, raw)
    }

    override suspend fun loadPendingRevocations(): List<PendingRevocation> = updatePendingRevocations { it }

    override suspend fun savePendingRevocations(revocations: List<PendingRevocation>) {
        updatePendingRevocations { revocations }
    }

    override suspend fun updatePendingRevocations(
        transform: (List<PendingRevocation>) -> List<PendingRevocation>,
    ): List<PendingRevocation> = withContext(Dispatchers.IO) {
        pendingStorageLock.withLock {
            try {
                val raw = prefs.getString(PENDING, null)
                var quarantine: String? = null
                val pending = try {
                    val encoded = raw?.let(cipher::decrypt)
                    PendingRevocationCodec.load(
                        encoded,
                        nowMillis(),
                        persist = { migrated -> seal(PENDING, migrated, durable = true) },
                        confirmPersisted = {
                            if (!prefs.edit().commit()) throw IOException("Pending revocations could not be confirmed")
                        },
                    )
                } catch (corrupt: CorruptTokenBlobException) {
                    quarantine = raw
                    emptyList()
                } catch (corrupt: SerializationException) {
                    quarantine = raw
                    emptyList()
                }
                val next = transform(pending)
                // Encrypt before editing so a key/provider failure cannot mutate the preference cache.
                val encodedNext = next.takeIf { it.isNotEmpty() }?.let { cipher.encrypt(encode(it)) }
                val editor = prefs.edit()
                quarantine?.let { original ->
                    preserve(editor, QUARANTINE_PREFIX, original)
                }
                if (encodedNext == null) editor.remove(PENDING) else editor.putString(PENDING, encodedNext)
                if (!editor.commit()) throw IOException("Pending revocations could not be saved")
                recovery.value = storedRecovery()
                next
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (failed: Exception) {
                throw persistenceFailure(failed)
            }
        }
    }

    private fun storedRecovery() =
        if (prefs.all.keys.any { it.startsWith(QUARANTINE_PREFIX) }) PendingRevocationRecovery.Quarantined
        else PendingRevocationRecovery.None

    private fun persistenceFailure(failed: Exception): PendingRevocationPersistenceException {
        recovery.value = PendingRevocationRecovery.RetryRequired
        return failed as? PendingRevocationPersistenceException ?: PendingRevocationPersistenceException(failed)
    }

    private fun seal(name: String, plain: String, durable: Boolean = false) {
        val encoded = cipher.encrypt(plain)
        if (durable) {
            if (!prefs.edit().putString(name, encoded).commit()) throw IOException("Pending revocations could not be saved")
        } else {
            prefs.edit { putString(name, encoded) }
        }
    }

    private fun encode(revocations: List<PendingRevocation>): String = JSONArray().also { array ->
        revocations.forEach {
            array.put(JSONObject().put("baseUrl", it.baseUrl).put(REFRESH, it.refreshToken).put("createdAt", it.createdAtMillis))
        }
    }.toString()

    private fun quarantineKey(raw: String, prefix: String): String = prefix +
        MessageDigest.getInstance("SHA-256").digest(raw.toByteArray(Charsets.UTF_8))
            .joinToString("") { "%02x".format(it) }

    private companion object {
        private val pendingStorageLock = Mutex()
        const val BLOB = "blob"
        const val PENDING = "pendingRevocations"
        const val QUARANTINE_PREFIX = "pendingRevocations.quarantine."
        const val ACCESS = "access"
        const val REFRESH = "refresh"
    }
}

private class AndroidTokenBlobCipher : TokenBlobCipher {
    override fun decrypt(encoded: String): String {
        val bytes = try { Base64.decode(encoded, Base64.NO_WRAP) } catch (invalid: IllegalArgumentException) {
            throw CorruptTokenBlobException(invalid)
        }
        if (bytes.size < IV_BYTES + TAG_BITS / 8) throw CorruptTokenBlobException()
        val cipher = Cipher.getInstance(TRANSFORMATION)
        // Key access/provider errors are retryable, not evidence that data can be removed.
        cipher.init(Cipher.DECRYPT_MODE, key(create = false), GCMParameterSpec(TAG_BITS, bytes, 0, IV_BYTES))
        return try {
            String(cipher.doFinal(bytes, IV_BYTES, bytes.size - IV_BYTES), Charsets.UTF_8)
        } catch (invalid: BadPaddingException) {
            throw CorruptTokenBlobException(invalid)
        }
    }

    override fun encrypt(plain: String): String {
        val cipher = Cipher.getInstance(TRANSFORMATION)
        cipher.init(Cipher.ENCRYPT_MODE, key(create = true))
        return Base64.encodeToString(cipher.iv + cipher.doFinal(plain.toByteArray(Charsets.UTF_8)), Base64.NO_WRAP)
    }

    private fun key(create: Boolean): SecretKey {
        val keyStore = KeyStore.getInstance(KEYSTORE).apply { load(null) }
        val existing = keyStore.getKey(ALIAS, null)
        if (existing is SecretKey) return existing
        if (existing != null || keyStore.containsAlias(ALIAS)) throw KeyStoreException("The existing token key cannot be replaced")
        if (!create) throw KeyStoreException("The existing token key is unavailable")
        val generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, KEYSTORE)
        generator.init(
            KeyGenParameterSpec.Builder(ALIAS, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM).setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setKeySize(256).build(),
        )
        return generator.generateKey()
    }

    private companion object {
        const val KEYSTORE = "AndroidKeyStore"
        const val ALIAS = "b4m.tokens.v1"
        const val TRANSFORMATION = "AES/GCM/NoPadding"
        const val IV_BYTES = 12
        const val TAG_BITS = 128
    }
}
