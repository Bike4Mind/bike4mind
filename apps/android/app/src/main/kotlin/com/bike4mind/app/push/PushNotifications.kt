package com.bike4mind.app.push

import android.annotation.SuppressLint
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.os.Build
import android.os.Bundle
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.edit
import com.bike4mind.app.MainActivity
import com.bike4mind.app.R
import com.bike4mind.app.ui.messageRes
import com.bike4mind.kit.approvals.PendingActionDecision
import com.bike4mind.kit.approvals.PendingActionFailure
import com.bike4mind.kit.push.NotificationAnswer
import com.bike4mind.kit.push.PushActions
import com.bike4mind.kit.push.PushTokenMemory

/** Channel and foreground display for pushes. The server's FCM payload is `notification` plus string `data`. */
internal object PushNotifications {
    /** Must match `default_notification_channel_id` in AndroidManifest.xml. */
    const val CHANNEL_ID = "b4m_default"

    fun createChannel(context: Context) {
        val channel = NotificationChannel(CHANNEL_ID, context.getString(R.string.notification_channel_default), NotificationManager.IMPORTANCE_DEFAULT)
        context.getSystemService(NotificationManager::class.java).createNotificationChannel(channel)
    }

    /**
     * FCM hands a notification message to the app instead of the system tray while the app is in the foreground,
     * so it is shown here. A data-only push (one with [actions]) always comes here, and gets its Approve and Deny
     * buttons. Tapping it opens the app with [data] as extras, as a system-tray tap would, so MainActivity routes
     * both the same way.
     */
    fun show(
        context: Context,
        title: String?,
        body: String?,
        tag: String?,
        data: Map<String, String> = emptyMap(),
        actions: PushActions? = null,
        silent: Boolean = false,
    ) {
        post(context, tag, data) { builder ->
            builder.setContentTitle(title).setContentText(body).setSilent(silent)
            if (actions != null) {
                // Below API 31 Android cannot ask for an unlock before running a button, so Approve is left to the
                // app, which a tap on the notification opens (behind the lock screen).
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                    builder.addAction(answerAction(context, tag, data, PendingActionDecision.APPROVE))
                }
                builder.addAction(answerAction(context, tag, data, PendingActionDecision.DENY))
            }
        }
    }

    /**
     * A resolved approval from the server: replaces the buttons silently, unless this notification already shows the
     * answer its own button gave, which says more.
     */
    fun showResolved(context: Context, title: String, body: String, tag: String?, data: Map<String, String>) {
        if (tag != null && isShowingAnswer(context, tag)) return
        show(context, title, body, tag, data, silent = true)
    }

    /** While a button is answering: no buttons, so a second tap cannot race the first. */
    fun showAnswering(context: Context, tag: String?, data: Map<String, String>, decision: PendingActionDecision) {
        val title = context.getString(if (decision == PendingActionDecision.APPROVE) R.string.notification_approving else R.string.notification_denying)
        post(context, tag, data) { it.setContentTitle(title).setSilent(true).setProgress(0, 0, true) }
    }

    /** Replaces the answered notification with how the answer ended; no buttons, since there is nothing left to answer. */
    fun showAnswer(context: Context, tag: String?, data: Map<String, String>, answer: NotificationAnswer) {
        val (title, body) = answerText(context, answer)
        post(context, tag, data) {
            it.setContentTitle(title).setContentText(body).setOnlyAlertOnce(true).addExtras(Bundle().apply { putBoolean(EXTRA_ANSWERED, true) })
        }
    }

    private fun isShowingAnswer(context: Context, tag: String): Boolean =
        context.getSystemService(NotificationManager::class.java).activeNotifications
            .any { it.tag == tag && it.notification.extras.getBoolean(EXTRA_ANSWERED) }

    private const val EXTRA_ANSWERED = "b4m.answered"

    @SuppressLint("MissingPermission") // Guarded by areNotificationsEnabled(), which covers POST_NOTIFICATIONS.
    private fun post(context: Context, tag: String?, data: Map<String, String>, build: (NotificationCompat.Builder) -> Unit) {
        val manager = NotificationManagerCompat.from(context)
        if (!manager.areNotificationsEnabled()) return
        val launch = Intent(context, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP)
        data.forEach { (key, value) -> launch.putExtra(key, value) }
        val open = PendingIntent.getActivity(
            context,
            // Distinct per notification: with one request code, FLAG_UPDATE_CURRENT would give every earlier
            // notification the newest one's extras.
            tag?.hashCode() ?: 0,
            launch,
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )
        val builder = NotificationCompat.Builder(context, CHANNEL_ID)
            .setSmallIcon(android.R.drawable.sym_def_app_icon)
            .setAutoCancel(true)
            .setContentIntent(open)
        build(builder)
        // The tag mirrors the server's collapse tag, so a redelivery replaces the entry instead of stacking.
        manager.notify(tag, 0, builder.build())
    }

    /**
     * Approve needs the device unlocked (it spends the user's tools and credits), which Android enforces from API 31;
     * Deny only stops, as on iOS. NotificationActionReceiver also refuses an Approve that arrives while locked.
     */
    private fun answerAction(context: Context, tag: String?, data: Map<String, String>, decision: PendingActionDecision): NotificationCompat.Action {
        val intent = Intent(context, NotificationActionReceiver::class.java)
            .putExtra(NotificationActionReceiver.EXTRA_DECISION, decision.wire)
        data.forEach { (key, value) -> intent.putExtra(key, value) }
        val pending = PendingIntent.getBroadcast(
            context,
            "${tag.orEmpty()}:${decision.wire}".hashCode(),
            intent,
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )
        val label = context.getString(if (decision == PendingActionDecision.APPROVE) R.string.approval_approve else R.string.approval_deny)
        return NotificationCompat.Action.Builder(null, label, pending)
            .setAuthenticationRequired(decision == PendingActionDecision.APPROVE)
            .build()
    }

    private fun answerText(context: Context, answer: NotificationAnswer): Pair<String, String> = when (answer) {
        is NotificationAnswer.Answered -> {
            val result = answer.result
            when {
                result.decision == PendingActionDecision.DENY ->
                    context.getString(R.string.approval_denied) to context.getString(R.string.notification_denied_body)
                result.toolSucceeded ->
                    context.getString(R.string.approval_approved) to (result.message ?: context.getString(R.string.notification_approved_body))
                else ->
                    context.getString(R.string.approval_approved_tool_failed) to
                        (result.message ?: context.getString(R.string.notification_approved_tool_failed_body))
            }
        }
        is NotificationAnswer.Failed -> {
            val title = if (answer.decision == PendingActionDecision.APPROVE) R.string.notification_approve_failed else R.string.notification_deny_failed
            val failure = answer.failure
            context.getString(title) to ((failure as? PendingActionFailure.Refused)?.reason ?: context.getString(failure.messageRes()))
        }
        is NotificationAnswer.OpenBrief ->
            context.getString(R.string.notification_open_brief_title) to context.getString(R.string.notification_open_brief_body)
        is NotificationAnswer.TimedOut -> {
            val title = if (answer.decision == PendingActionDecision.APPROVE) R.string.notification_approve_sent else R.string.notification_deny_sent
            context.getString(title) to context.getString(R.string.notification_sent_body)
        }
        NotificationAnswer.Locked ->
            context.getString(R.string.notification_approve_failed) to context.getString(R.string.notification_locked_body)
    }
}

/** The last token the server accepted, in plain preferences: an FCM token is an address, not a credential. */
internal class SharedPreferencesPushTokenMemory(context: Context) : PushTokenMemory {
    private val prefs = context.getSharedPreferences("b4m.push", Context.MODE_PRIVATE)

    override suspend fun load(): String? = prefs.getString(KEY, null)

    override suspend fun save(token: String?) = prefs.edit { if (token == null) remove(KEY) else putString(KEY, token) }

    private companion object {
        const val KEY = "serverToken"
    }
}
