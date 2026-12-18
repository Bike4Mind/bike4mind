package com.bike4mind.app.push

import com.bike4mind.app.B4MApplication
import com.bike4mind.kit.push.DrawnPush
import com.google.firebase.messaging.FirebaseMessagingService
import com.google.firebase.messaging.RemoteMessage
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.launch

class B4MMessagingService : FirebaseMessagingService() {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)

    /** FCM issued or rotated the token. The coordinator registers it once a session is active and push is allowed. */
    override fun onNewToken(token: String) {
        val graph = (application as B4MApplication).graph.value ?: return
        scope.launch { graph.push.onDeviceToken(token) }
    }

    /**
     * Reached for every data-only push, which the app draws with its buttons, and for a notification message only
     * while the app is in the foreground; a backgrounded app gets those from the system tray.
     */
    override fun onMessageReceived(message: RemoteMessage) {
        val notification = message.notification
        if (notification == null) {
            val drawn = DrawnPush.from(message.data::get) ?: return
            val tag = drawn.tag ?: message.collapseKey
            if (drawn.resolved) {
                PushNotifications.showResolved(this, drawn.title, drawn.body, tag, message.data)
            } else {
                PushNotifications.show(this, drawn.title, drawn.body, tag, message.data, drawn.actions)
            }
            return
        }
        PushNotifications.show(
            this,
            notification.title,
            notification.body,
            tag = notification.tag ?: message.collapseKey,
            data = message.data,
        )
    }
}
