package com.bike4mind.app.storage

import android.content.Context
import com.bike4mind.client.B4MClientJson
import com.bike4mind.kit.voice.VoiceAccount
import com.bike4mind.kit.voice.VoiceSelection
import com.bike4mind.kit.voice.VoiceSelectionStore

/**
 * The premium voice picked on this device, one per account and server. Kept on the device only: the server's
 * `preferredVoice` is the web app's setting and may name a voice from another provider. Twin of apps/ios
 * UserDefaultsVoiceSelectionStore.
 */
class PreferencesVoiceSelectionStore(context: Context) : VoiceSelectionStore {
    private val preferences = context.applicationContext.getSharedPreferences(FILE, Context.MODE_PRIVATE)

    override fun selection(account: VoiceAccount): VoiceSelection? = preferences.getString(key(account), null)?.let { raw ->
        runCatching { B4MClientJson.decodeFromString(VoiceSelection.serializer(), raw) }.getOrNull()
    }

    override fun setSelection(selection: VoiceSelection?, account: VoiceAccount) {
        preferences.edit().apply {
            if (selection == null) {
                remove(key(account))
            } else {
                putString(key(account), B4MClientJson.encodeToString(VoiceSelection.serializer(), selection))
            }
        }.apply()
    }

    private fun key(account: VoiceAccount) = "${account.host}|${account.userId}"

    private companion object {
        const val FILE = "b4m.voice_selection"
    }
}
