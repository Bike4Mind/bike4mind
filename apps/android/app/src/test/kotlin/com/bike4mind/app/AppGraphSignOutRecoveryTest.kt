package com.bike4mind.app

import android.content.Context
import android.net.Uri
import android.content.SharedPreferences
import androidx.work.Configuration
import androidx.work.testing.SynchronousExecutor
import androidx.work.testing.WorkManagerTestInitHelper
import androidx.compose.material3.MaterialTheme
import androidx.compose.ui.test.assertDoesNotExist
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.performClick
import com.bike4mind.app.capture.CaptureWorker
import com.bike4mind.app.storage.KeystoreTokenStore
import com.bike4mind.app.storage.TokenBlobCipher
import com.bike4mind.app.ui.SignOutFailureNotice
import com.bike4mind.kit.auth.PendingRevocationPersistenceException
import com.bike4mind.kit.auth.PendingRevocationRecovery
import com.bike4mind.kit.auth.Tokens
import com.bike4mind.kit.capture.CaptureDestination
import com.bike4mind.kit.capture.IncomingFile
import com.bike4mind.kit.environment.ServerEnvironment
import io.ktor.client.engine.mock.MockEngine
import io.ktor.client.engine.mock.respond
import io.ktor.http.HttpStatusCode
import io.ktor.http.HttpHeaders
import io.ktor.http.headersOf
import java.io.ByteArrayInputStream
import java.io.File
import java.io.IOException
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [36])
class AppGraphSignOutRecoveryTest {
    @get:Rule val compose = createComposeRule()

    private class FixtureCipher : TokenBlobCipher {
        override fun encrypt(plain: String) = "fixture:$plain"
        override fun decrypt(encoded: String): String {
            check(encoded.startsWith("fixture:"))
            return encoded.removePrefix("fixture:")
        }
    }

    /** An applied write whose disk-completion acknowledgment fails, including the live memory update. */
    private class WriteAckPreferences(private val real: SharedPreferences) : SharedPreferences by real {
        var failPendingWriteAck = false
        override fun edit(): SharedPreferences.Editor {
            val delegate = real.edit()
            var pendingWrite = false
            return object : SharedPreferences.Editor by delegate {
                override fun putString(key: String, value: String?): SharedPreferences.Editor {
                    if (key == "pendingRevocations") pendingWrite = true
                    delegate.putString(key, value)
                    return this
                }
                override fun remove(key: String): SharedPreferences.Editor {
                    if (key == "pendingRevocations") pendingWrite = true
                    delegate.remove(key)
                    return this
                }
                override fun commit(): Boolean {
                    val applied = delegate.commit()
                    return applied && !(pendingWrite && failPendingWriteAck)
                }
            }
        }
    }

    @Test
    fun failedSignOutKeepsCredentialsAndCaptureThenVisibleRetryCompletesDurablyOnce() = runTest {
        val context: Context = RuntimeEnvironment.getApplication()
        WorkManagerTestInitHelper.initializeTestWorkManager(
            context, Configuration.Builder().setExecutor(SynchronousExecutor()).build(),
        )
        val environment = ServerEnvironment.Custom("https://graph-recovery.example.test")
        val preferences = context.getSharedPreferences("graph-recovery-test", Context.MODE_PRIVATE)
        assertTrue(preferences.edit().clear().commit())
        val wrapped = WriteAckPreferences(preferences)
        val store = KeystoreTokenStore(wrapped, FixtureCipher(), { 123 })
        store.save(Tokens("access", "refresh"))
        val activeBlob = preferences.getString("blob", null)
        val originalUnknown = "fixture:malformed-pending-json"
        assertTrue(preferences.edit().putString("pendingRevocations", originalUnknown).commit())
        var logoutCalls = 0
        var pushCalls = 0
        val engine = MockEngine { request ->
            assertEquals("/api/logout", request.url.encodedPath)
            logoutCalls++
            respond("", HttpStatusCode.ServiceUnavailable)
        }
        val graph = AppGraph(context, environment, AppGraphAuthOverrides(engine, store, nowMillis = { 123 }) {
            pushCalls++
            throw IOException("Injected push failure")
        })
        val root = File(context.filesDir, "capture/" + environment.host)
        root.deleteRecursively()
        try {
            graph.session.restore()
            val payload = "original attachment".toByteArray()
            val job = graph.capture.enqueue(
                CaptureDestination.NewChat,
                "unsent message",
                listOf(IncomingFile("attachment.txt", "text/plain") { ByteArrayInputStream(payload) }),
            )
            val jobFile = File(root, "jobs/${job.id}.json")
            val payloadFile = File(root, "payloads/${job.id}/attachment.txt")
            val jobBytes = jobFile.readBytes()
            compose.setContent { MaterialTheme { SignOutFailureNotice(graph) } }

            wrapped.failPendingWriteAck = true
            graph.signOut()

            assertEquals(1, pushCalls)
            assertEquals(1, logoutCalls) // Push unregister failure did not skip the real session operation.
            assertTrue(graph.session.isSignedIn.value)
            assertEquals("access", graph.session.accessToken())
            assertEquals(activeBlob, preferences.getString("blob", null))
            assertArrayEquals(jobBytes, jobFile.readBytes())
            assertArrayEquals(payload, payloadFile.readBytes())
            assertEquals(job.id, graph.capture.jobs.value.single().id)
            assertNotNull(graph.signOutError.value)
            compose.onNodeWithTag("session-recovery-notice").assertIsDisplayed()
            compose.onNodeWithTag("session-recovery-retry").assertIsDisplayed()

            wrapped.failPendingWriteAck = false
            compose.onNodeWithTag("session-recovery-retry").performClick()
            compose.waitUntil(timeoutMillis = 5_000) { graph.signOutError.value == null }

            assertEquals(2, pushCalls)
            assertEquals(2, logoutCalls)
            assertFalse(graph.session.isSignedIn.value)
            assertNull(store.load())
            val pending = store.loadPendingRevocations()
            assertEquals(1, pending.size) // Cached first append must not duplicate the same sign-out on Retry.
            assertEquals("refresh", pending.single().refreshToken)
            assertEquals(123L, pending.single().createdAtMillis)
            assertEquals(PendingRevocationRecovery.Quarantined, graph.session.pendingRevocationRecovery.value)
            assertEquals(
                listOf(originalUnknown),
                preferences.all.filterKeys { it.startsWith("pendingRevocations.quarantine.") }.values.toList(),
            )
            compose.onNodeWithTag("session-recovery-notice").assertDoesNotExist()
            // AppRoot invokes this only after signedIn becomes false; the failed attempt must never get here.
            graph.onSessionEnded()
            assertFalse(jobFile.exists())
            assertFalse(payloadFile.exists())
        } finally {
            graph.close()
            root.deleteRecursively()
            preferences.edit().clear().commit()
        }
    }
    @Test
    fun corruptActiveIdentityRefusesValidPendingOAuthCallbackAndWorkerCannotSendOldCaptures() = runTest {
        val context: Context = RuntimeEnvironment.getApplication()
        val environment = ServerEnvironment.Custom("https://corrupt-identity.example.test")
        val preferences = context.getSharedPreferences("corrupt-identity-test", Context.MODE_PRIVATE)
        assertTrue(preferences.edit().clear().commit())
        val original = "fixture:corrupt-old-identity"
        assertTrue(preferences.edit().putString("blob", original).commit())
        val store = KeystoreTokenStore(preferences, FixtureCipher(), { 123 })
        val requests = mutableListOf<String>()
        val engine = MockEngine { request ->
            requests += request.url.encodedPath
            assertEquals("/api/oauth/token", request.url.encodedPath)
            respond(
                """{"access_token":"account-b-access","refresh_token":"account-b-refresh"}""",
                HttpStatusCode.OK,
                headersOf(HttpHeaders.ContentType, "application/json"),
            )
        }
        val graph = AppGraph(context, environment, AppGraphAuthOverrides(engine, store, nowMillis = { 123 }) {})
        val root = File(context.filesDir, "capture/" + environment.host)
        root.deleteRecursively()
        suspend fun refuses(block: suspend () -> Unit) {
            try {
                block()
                org.junit.Assert.fail("Unknown active identity must remain a typed recovery refusal")
            } catch (expected: PendingRevocationPersistenceException) {
                // No credential or capture ownership is inferred from the next sign-in.
            }
        }
        try {
            val bytes = "old account attachment".toByteArray()
            val job = graph.capture.enqueue(
                CaptureDestination.NewChat, "old account text",
                listOf(IncomingFile("old.txt", "text/plain") { ByteArrayInputStream(bytes) }),
            )
            val jobFile = File(root, "jobs/${job.id}.json")
            val payload = File(root, "payloads/${job.id}/old.txt")
            val jobBytes = jobFile.readBytes()
            // A browser sign-in request can already be pending when the corrupted identity is restored.
            val state = Uri.parse(graph.beginSignIn()).getQueryParameter("state")!!
            refuses { graph.session.restore() }

            val callback = Uri.parse(graph.oauth.redirectUri).buildUpon()
                .appendQueryParameter("state", state).appendQueryParameter("code", "valid-code-b").build().toString()
            refuses { graph.completeSignIn(callback) }
            assertEquals(listOf("/api/oauth/token"), requests)
            assertFalse(graph.session.isSignedIn.value)
            assertNull(graph.session.accessToken())
            assertEquals(original, preferences.getString("blob", null))
            assertEquals(PendingRevocationRecovery.RetryRequired, graph.session.pendingRevocationRecovery.value)

            // Calls the exact sequence used by CaptureWorker.doWork, not a mirrored test implementation.
            refuses { CaptureWorker.runForGraph(graph) }
            assertEquals(listOf("/api/oauth/token"), requests) // No upload registration or old chat POST with B.
            assertArrayEquals(jobBytes, jobFile.readBytes())
            assertArrayEquals(bytes, payload.readBytes())
            assertFalse(preferences.all.keys.any { it.startsWith("tokenBlob.quarantine.") })
        } finally {
            graph.close()
            root.deleteRecursively()
            preferences.edit().clear().commit()
            context.getSharedPreferences("b4m.pending_sign_in", Context.MODE_PRIVATE).edit().clear().commit()
        }
    }

}
