package com.bike4mind.kit.auth

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith

class PendingRevocationCodecTest {
    private val now = 1_800_000_000_000L
    private val legacy = """[{"baseUrl":"https://legacy.example.test","refresh":"legacy"}]"""

    @Test
    fun anUndatedQueueIsPersistedOnceBeforeItIsReturned() {
        var stored = legacy
        val first = PendingRevocationCodec.load(stored, now, persist = { stored = it }, confirmPersisted = {})
        assertEquals(listOf(PendingRevocation("https://legacy.example.test", "legacy", now)), first)
        var rewrites = 0
        val second = PendingRevocationCodec.load(stored, now + 100, persist = { rewrites++ }, confirmPersisted = {})
        assertEquals(first, second)
        assertEquals(0, rewrites)
    }

    @Test
    fun aFailedMigrationDoesNotReturnOrEraseTheOriginalQueue() {
        var stored = legacy
        assertFailsWith<IllegalStateException> {
            PendingRevocationCodec.load(stored, now, persist = { error("Injected migration write failure") }, confirmPersisted = {})
        }
        assertEquals(legacy, stored)
        val retried = PendingRevocationCodec.load(stored, now + 100, persist = { stored = it }, confirmPersisted = {})
        assertEquals(now + 100, retried.single().createdAtMillis)
    }

    @Test
    fun mixedRecordsKeepTheExistingTimestampAndAgeLimit() {
        val mixed = """[{"baseUrl":"https://legacy.example.test","refresh":"legacy"},{"baseUrl":"https://dated.example.test","refresh":"dated","createdAt":0}]"""
        val loaded = PendingRevocationCodec.load(mixed, now, persist = {}, confirmPersisted = {})
        assertEquals(listOf(now, 0L), loaded.map { it.createdAtMillis })
        assertEquals(listOf(loaded.first()), PendingRevocation.bounded(loaded, now))
    }
    @Test
    fun aFailedCommitCannotBeBypassedByItsDatedMemoryCache() {
        var cached = legacy
        var persisted = legacy
        var failing = true
        fun save(encoded: String) {
            cached = encoded
            if (failing) error("Injected disk commit failure after memory update")
            persisted = encoded
        }
        fun confirmPersisted() {
            if (failing) error("Injected confirmation failure")
            persisted = cached
        }
        assertFailsWith<IllegalStateException> { PendingRevocationCodec.load(cached, now, ::save, ::confirmPersisted) }
        assertEquals(legacy, persisted)
        assertFailsWith<IllegalStateException> { PendingRevocationCodec.load(cached, now + 100, ::save, ::confirmPersisted) }
        failing = false
        val recovered = PendingRevocationCodec.load(cached, now + 200, ::save, ::confirmPersisted)
        assertEquals(now, recovered.single().createdAtMillis)
        assertEquals(cached, persisted)
    }

    @Test
    fun aFailedClearCannotExposeAnEmptyCacheBeforeDiskConfirmation() {
        val cached: String? = null
        var persisted: String? = legacy
        var failing = true
        fun load() = PendingRevocationCodec.load(
            cached,
            now,
            persist = { error("Empty queue must not be recreated") },
            confirmPersisted = {
                if (failing) error("Injected clear confirmation failure")
                persisted = cached
            },
        )
        assertFailsWith<IllegalStateException> { load() }
        assertEquals(legacy, persisted)
        failing = false
        assertEquals(emptyList(), load())
        assertEquals(null, persisted)
    }

    @Test
    fun aDatedQueueWrittenByTheAndroidStoreLoadsWithoutMigration() {
        val written = """[{"baseUrl":"https://example.test","refresh":"token","createdAt":123}]"""
        var confirmations = 0
        val loaded = PendingRevocationCodec.load(written, now, persist = { error("Already dated") }, confirmPersisted = { confirmations++ })
        assertEquals(listOf(PendingRevocation("https://example.test", "token", 123)), loaded)
        assertEquals(1, confirmations)
    }

    @Test
    fun aBlankRequiredFieldIsUnknownDataRatherThanAnEmptySuccessfulQueue() {
        val invalid = """[{"baseUrl":"https://example.test","refresh":""}]"""
        var writes = 0
        assertFailsWith<kotlinx.serialization.SerializationException> {
            PendingRevocationCodec.load(invalid, now, persist = { writes++ }, confirmPersisted = { writes++ })
        }
        assertEquals(0, writes)
    }

}
