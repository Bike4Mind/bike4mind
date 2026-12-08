package com.bike4mind.app.storage

import android.content.Context
import android.content.SharedPreferences
import com.bike4mind.kit.auth.PendingRevocation
import com.bike4mind.kit.auth.PendingRevocationPersistenceException
import com.bike4mind.kit.auth.PendingRevocationRecovery
import com.bike4mind.kit.auth.Tokens
import java.security.GeneralSecurityException
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [36])
class KeystoreTokenStoreRecoveryTest {
    private val context: Context get() = RuntimeEnvironment.getApplication()
    private val known = PendingRevocation("https://example.test", "known", 123)
    private val malformed = "enc:not-json"

    private class TestCipher : TokenBlobCipher {
        var transientFailure = false
        override fun encrypt(plain: String): String {
            if (transientFailure) throw GeneralSecurityException("Injected key unavailable")
            return "enc:$plain"
        }
        override fun decrypt(encoded: String): String {
            if (transientFailure) throw GeneralSecurityException("Injected key unavailable")
            if (!encoded.startsWith("enc:")) throw CorruptTokenBlobException()
            return encoded.removePrefix("enc:")
        }
    }

    private fun prefs(name: String): SharedPreferences = context.getSharedPreferences(name, Context.MODE_PRIVATE).also {
        assertTrue(it.edit().clear().commit())
    }

    private suspend fun expectPersistenceFailure(block: suspend () -> Unit) {
        try {
            block()
            fail("Expected durable storage failure")
        } catch (expected: PendingRevocationPersistenceException) {
            // Typed Retry path, not malformed data silently treated as an empty queue.
        }
    }

    @Test
    fun aTruncatedRealEncryptedEnvelopeIsPreservedBeforeAnyKeystoreAccess() = runTest {
        val preferences = context.getSharedPreferences("b4m.tokens", Context.MODE_PRIVATE)
        assertTrue(preferences.edit().clear().commit())
        val original = android.util.Base64.encodeToString(ByteArray(13), android.util.Base64.NO_WRAP)
        assertTrue(preferences.edit().putString("pendingRevocations", original).commit())
        val store = KeystoreTokenStore(context, { 123 })
        assertEquals(emptyList<PendingRevocation>(), store.loadPendingRevocations())
        assertEquals(listOf(original), preferences.all.filterKeys { it.startsWith("pendingRevocations.quarantine.") }.values.toList())
        assertEquals(PendingRevocationRecovery.Quarantined, store.pendingRevocationRecovery.value)
    }

    @Test
    fun malformedQueueAndKnownAppendCommitTogetherAndRemainDistinctAfterRestart() = runTest {
        val preferences = prefs("malformed")
        preferences.edit().putString("pendingRevocations", malformed).commit()
        val store = KeystoreTokenStore(preferences, TestCipher(), { 123 })
        store.updatePendingRevocations { it + known }
        val quarantines = preferences.all.filterKeys { it.startsWith("pendingRevocations.quarantine.") }
        assertEquals(listOf(malformed), quarantines.values.toList())
        assertEquals(listOf(known), store.loadPendingRevocations())
        assertEquals(PendingRevocationRecovery.Quarantined, store.pendingRevocationRecovery.value)
        val restarted = KeystoreTokenStore(preferences, TestCipher(), { 999 })
        assertEquals(listOf(known), restarted.loadPendingRevocations())
        restarted.updatePendingRevocations { emptyList() }
        assertEquals(PendingRevocationRecovery.Quarantined, restarted.pendingRevocationRecovery.value)
        assertEquals(quarantines, preferences.all.filterKeys { it.startsWith("pendingRevocations.quarantine.") })
    }

    @Test
    fun distinctCorruptBlobsAreNeverOverwrittenAndIntegrityFailuresArePreserved() = runTest {
        val preferences = prefs("collision")
        val store = KeystoreTokenStore(preferences, TestCipher(), { 123 })
        preferences.edit().putString("pendingRevocations", malformed).commit()
        store.updatePendingRevocations { it + known }
        preferences.edit().putString("pendingRevocations", "bad-integrity").commit()
        store.updatePendingRevocations { it + known }
        assertEquals(
            setOf(malformed, "bad-integrity"),
            preferences.all.filterKeys { it.startsWith("pendingRevocations.quarantine.") }.values.toSet(),
        )
    }

    @Test
    fun unavailableKeyAndUnreadableActiveTokenLeaveOriginalBytesUntouched() = runTest {
        val preferences = prefs("unavailable")
        preferences.edit().putString("pendingRevocations", malformed).putString("blob", "bad-active").commit()
        val cipher = TestCipher().apply { transientFailure = true }
        val store = KeystoreTokenStore(preferences, cipher, { 123 })
        expectPersistenceFailure { store.updatePendingRevocations { it + known } }
        assertEquals(malformed, preferences.getString("pendingRevocations", null))
        assertFalse(preferences.all.keys.any { it.startsWith("pendingRevocations.quarantine.") })
        cipher.transientFailure = false
        expectPersistenceFailure { store.load() }
        assertEquals("bad-active", preferences.getString("blob", null))
    }

    @Test
    fun savingAndClearingCorruptActiveCredentialsRefusesWithoutChangingAnyBytes() = runTest {
        val preferences = prefs("active-preserved")
        val store = KeystoreTokenStore(preferences, TestCipher(), { 123 })
        for (original in listOf("enc:malformed-active-json", "bad-active-integrity")) {
            assertTrue(preferences.edit().putString("blob", original).commit())
            val before = preferences.all.toMap()
            expectPersistenceFailure { store.save(Tokens("new-access", "new-refresh")) }
            assertEquals(before, preferences.all)
            expectPersistenceFailure { store.clear() }
            assertEquals(before, preferences.all)
            expectPersistenceFailure { store.load() }
            assertEquals(before, preferences.all)
            assertEquals(PendingRevocationRecovery.RetryRequired, store.pendingRevocationRecovery.value)
        }
    }

    @Test
    fun transientActiveKeyFailureCannotOverwriteOrClearOriginalCredentials() = runTest {
        val preferences = prefs("active-unavailable")
        preferences.edit().putString("blob", "enc:old-data").commit()
        val before = preferences.all.toMap()
        val cipher = TestCipher().apply { transientFailure = true }
        val store = KeystoreTokenStore(preferences, cipher, { 123 })
        expectPersistenceFailure { store.save(Tokens("new", "new-refresh")) }
        assertEquals(before, preferences.all)
        expectPersistenceFailure { store.clear() }
        assertEquals(before, preferences.all)
        assertEquals(PendingRevocationRecovery.RetryRequired, store.pendingRevocationRecovery.value)
    }

    @Test
    fun failedActiveSaveAndClearCannotBeExposedFromThePreferenceMemoryCache() = runTest {
        val cached = prefs("active-cache")
        val disk = prefs("active-disk")
        val original = """enc:{"access":"old","refresh":"old-refresh"}"""
        cached.edit().putString("blob", original).commit()
        disk.edit().putString("blob", original).commit()
        val seam = CacheAndDiskPreferences(cached, disk).apply { failDisk = true }
        val store = KeystoreTokenStore(seam, TestCipher(), { 123 })
        expectPersistenceFailure { store.save(Tokens("new", "new-refresh")) }
        expectPersistenceFailure { store.load() }
        assertEquals(original, disk.getString("blob", null))
        seam.failDisk = false
        assertEquals(Tokens("new", "new-refresh"), store.load())
        assertEquals(cached.all, disk.all)
        assertFalse(disk.all.keys.any { it.startsWith("tokenBlob.quarantine.") })

        seam.failDisk = true
        expectPersistenceFailure { store.clear() }
        assertEquals(null, cached.getString("blob", null))
        expectPersistenceFailure { store.load() }
        assertTrue(disk.contains("blob"))
        seam.failDisk = false
        assertEquals(null, store.load())
        assertFalse(disk.contains("blob"))
    }

    /** Real SharedPreferences back both maps; only the disk completion boundary is injected. */
    private class CacheAndDiskPreferences(
        private val cached: SharedPreferences,
        private val disk: SharedPreferences,
    ) : SharedPreferences by cached {
        var failDisk = false
        override fun edit(): SharedPreferences.Editor {
            val editor = cached.edit()
            return object : SharedPreferences.Editor by editor {
                override fun putString(key: String, value: String?): SharedPreferences.Editor {
                    editor.putString(key, value)
                    return this
                }
                override fun remove(key: String): SharedPreferences.Editor {
                    editor.remove(key)
                    return this
                }
                override fun clear(): SharedPreferences.Editor {
                    editor.clear()
                    return this
                }
                override fun commit(): Boolean {
                    assertTrue(editor.commit())
                    if (failDisk) return false
                    val saved = disk.edit().clear()
                    cached.all.forEach { (key, value) ->
                        check(value is String) { "Only token-store string values belong in this fixture" }
                        saved.putString(key, value)
                    }
                    return saved.commit()
                }
                override fun apply() { commit() }
            }
        }
    }

    @Test
    fun failedCommitUpdatesCacheButCannotBypassConfirmationAndRestartPreservesOriginal() = runTest {
        val cached = prefs("cache")
        val disk = prefs("disk")
        cached.edit().putString("pendingRevocations", malformed).commit()
        disk.edit().putString("pendingRevocations", malformed).commit()
        val seam = CacheAndDiskPreferences(cached, disk).apply { failDisk = true }
        val store = KeystoreTokenStore(seam, TestCipher(), { 123 })
        expectPersistenceFailure { store.updatePendingRevocations { it + known } }
        assertEquals(malformed, disk.getString("pendingRevocations", null))
        assertTrue(cached.all.keys.any { it.startsWith("pendingRevocations.quarantine.") })
        expectPersistenceFailure { store.loadPendingRevocations() }
        assertEquals(malformed, disk.getString("pendingRevocations", null))

        // A process restart sees the original durable malformed queue, not the failed cached replacement.
        val restarted = KeystoreTokenStore(disk, TestCipher(), { 123 })
        restarted.updatePendingRevocations { it + known }
        assertEquals(listOf(known), restarted.loadPendingRevocations())
        assertEquals(1, disk.all.keys.count { it.startsWith("pendingRevocations.quarantine.") })
        seam.failDisk = false
        assertEquals(listOf(known), store.loadPendingRevocations())
        assertEquals(cached.all, disk.all)
    }
}
