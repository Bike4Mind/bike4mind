package com.bike4mind.app.push

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import com.bike4mind.app.B4MApplication
import com.bike4mind.kit.approvals.PendingActionDecision
import com.bike4mind.kit.approvals.PendingActionFailure
import com.bike4mind.kit.push.NotificationAnswer
import com.bike4mind.kit.push.PushActions
import kotlinx.coroutines.TimeoutCancellationException
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeout

/**
 * A notification's Approve or Deny (PushNotifications.answerAction). Answers in the background, then replaces the
 * notification with how it ended. The extras are the push's own `data` plus the decision.
 */
class NotificationActionReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        val decision = intent.getStringExtra(EXTRA_DECISION)?.let { wire -> PendingActionDecision.entries.firstOrNull { it.wire == wire } } ?: return
        val extras = intent.extras ?: return
        val data = extras.keySet().filter { it != EXTRA_DECISION }.mapNotNull { key -> extras.getString(key)?.let { key to it } }.toMap()
        val actions = PushActions.from(data::get) ?: return
        val application = context.applicationContext as B4MApplication
        val graph = application.graph.value ?: return
        val pending = goAsync()
        application.scope.launch {
            try {
                // A cold start from the button has not loaded the stored session yet.
                if (graph.session.accessToken() == null) graph.session.restore()
                val answer = try {
                    withTimeout(ANSWER_TIMEOUT_MS) { graph.notificationAnswers.answer(actions, decision) }
                } catch (slow: TimeoutCancellationException) {
                    NotificationAnswer.Failed(decision, PendingActionFailure.Offline)
                }
                PushNotifications.showAnswer(context, data["tag"], data, answer)
            } finally {
                pending.finish()
            }
        }
    }

    companion object {
        const val EXTRA_DECISION = "b4m.notificationDecision"

        /** Under the ten seconds a receiver gets after goAsync(), leaving time to post the result. */
        private const val ANSWER_TIMEOUT_MS = 8_000L
    }
}
