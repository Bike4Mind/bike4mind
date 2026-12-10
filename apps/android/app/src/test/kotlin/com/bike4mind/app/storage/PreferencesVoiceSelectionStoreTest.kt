package com.bike4mind.app.storage

import com.bike4mind.kit.voice.VoiceAccount
import com.bike4mind.kit.voice.VoiceSelection
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [36])
class PreferencesVoiceSelectionStoreTest {
    private val app = RuntimeEnvironment.getApplication()
    private val staging = VoiceAccount.of("user-1", "https://app.staging.example.test")
    private val rachel = VoiceSelection("v1", "Rachel")

    @Test
    fun aSelectionSurvivesANewStore() {
        PreferencesVoiceSelectionStore(app).setSelection(rachel, staging)

        assertEquals(rachel, PreferencesVoiceSelectionStore(app).selection(staging))
    }

    @Test
    fun selectionsAreKeptPerAccountAndServer() {
        val store = PreferencesVoiceSelectionStore(app)
        store.setSelection(rachel, staging)

        assertNull(store.selection(VoiceAccount.of("user-2", "https://app.staging.example.test")))
        assertNull(store.selection(VoiceAccount.of("user-1", "https://app.example.test")))
    }

    @Test
    fun clearingASelectionForgetsIt() {
        val store = PreferencesVoiceSelectionStore(app)
        store.setSelection(rachel, staging)
        store.setSelection(null, staging)

        assertNull(PreferencesVoiceSelectionStore(app).selection(staging))
    }
}
