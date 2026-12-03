package com.bike4mind.app.push

import android.app.KeyguardManager
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import com.bike4mind.app.B4MApplication
import com.bike4mind.kit.approvals.PendingActionDecision
import com.bike4mind.kit.push.NotificationAnswer
import com.bike4mind.kit.push.PushActions
import kotlinx.coroutines.TimeoutCancellationException
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeout

/**
 * A notification's Approve or Deny (PushNotifications.answerAction). Shows that it is answering, answers in the
 * background, then replaces the notification with how it ended. The extras are the push's own `data` plus the decision.
 */
class NotificationActionReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        val request = parse(intent) ?: return
        val application = context.applicationContext as B4MApplication
        val graph = application.graph.value ?: return
        val locked = context.getSystemService(KeyguardManager::class.java)?.isDeviceLocked ?: true
        val tag = request.data["tag"]
        PushNotifications.showAnswering(context, tag, request.data, request.decision)
        val pending = goAsync()
        application.scope.launch {
            try {
                val answer = answer(request, locked) { actions, decision ->
                    // A cold start from the button has not loaded the stored session yet.
                    if (graph.session.accessToken() == null) graph.session.restore()
                    graph.notificationAnswers.answer(actions, decision)
                }
                PushNotifications.showAnswer(context, tag, request.data, answer)
            } finally {
                pending.finish()
            }
        }
    }

    /** What a button asked for: the decision, and the push it came from. */
    data class Request(val decision: PendingActionDecision, val actions: PushActions, val data: Map<String, String>)

    companion object {
        const val EXTRA_DECISION = "b4m.notificationDecision"

        /** Under the ten seconds a receiver gets after goAsync(), leaving time to post the result. */
        const val ANSWER_TIMEOUT_MS = 8_000L

        /** Null for anything that is not a button this app drew: an unknown decision, or a push with no actions. */
        fun parse(intent: Intent): Request? {
            val decision = intent.getStringExtra(EXTRA_DECISION)?.let { wire -> PendingActionDecision.entries.firstOrNull { it.wire == wire } }
                ?: return null
            val extras = intent.extras ?: return null
            val data = extras.keySet().filter { it != EXTRA_DECISION }.mapNotNull { key -> extras.getString(key)?.let { key to it } }.toMap()
            val actions = PushActions.from(data::get) ?: return null
            return Request(decision, actions, data)
        }

        /**
         * Answers [request], or says why not. Approve is refused while [locked]: the button is only drawn where Android
         * asks for an unlock first (PushNotifications.answerAction), so this is the backstop. A reply slower than
         * [timeoutMs] is [NotificationAnswer.TimedOut], not a failure, since an approval may still be running its tool.
         */
        suspend fun answer(
            request: Request,
            locked: Boolean,
            timeoutMs: Long = ANSWER_TIMEOUT_MS,
            answerer: suspend (PushActions, PendingActionDecision) -> NotificationAnswer,
        ): NotificationAnswer {
            if (locked && request.decision == PendingActionDecision.APPROVE) return NotificationAnswer.Locked
            return try {
                withTimeout(timeoutMs) { answerer(request.actions, request.decision) }
            } catch (slow: TimeoutCancellationException) {
                NotificationAnswer.TimedOut(request.decision)
            }
        }
    }
}
