package com.bike4mind.kit.push

import com.bike4mind.kit.approvals.PendingActionApi
import com.bike4mind.kit.approvals.PendingActionDecision
import com.bike4mind.kit.approvals.PendingActionFailure
import com.bike4mind.kit.approvals.PendingActionOutcome
import com.bike4mind.kit.approvals.PendingActionResult
import com.bike4mind.kit.approvals.PendingActionTarget
import com.bike4mind.kit.approvals.PendingActionWire
import com.bike4mind.kit.briefs.BriefApi
import com.bike4mind.kit.links.Route
import com.bike4mind.kit.networking.ApiException
import com.bike4mind.kit.networking.UpgradeRequiredException
import java.io.IOException
import kotlinx.coroutines.CancellationException

/**
 * The Approve and Deny buttons a data-only push asks for, and what they answer. Must stay in sync with
 * buildFcmMessage in apps/workers/src/events/sendPush.ts, which names them in `data.actions`.
 */
sealed interface PushActions {
    /** An `approval_needed` push: answers exactly the pending action it names. */
    data class Approval(val target: PendingActionTarget) : PushActions

    /** A `brief_ready` push for a brief whose one decision is an approval. */
    data class BriefApproval(val briefId: String) : PushActions

    companion object {
        fun from(data: (String) -> String?): PushActions? = when (data("actions")) {
            "approval" -> {
                val questId = data("questId")?.takeIf(Route::isValidId)
                val ts = data("pendingActionTs")?.toLongOrNull()?.takeIf { it > 0 }
                if (questId != null && ts != null) Approval(PendingActionTarget(questId, ts)) else null
            }
            "brief_approval" -> data("briefId")?.takeIf(Route::isValidId)?.let(::BriefApproval)
            else -> null
        }
    }
}

/**
 * A push the app draws itself: a data-only message carries its copy and tag in `data`, since there is no
 * `notification` block. Null for anything else, which the system tray (or the foreground path) shows as sent.
 */
data class DrawnPush(
    val title: String,
    val body: String,
    val tag: String?,
    val actions: PushActions?,
    /** An approval answered somewhere: shown silently, and not over an answer the notification already shows. */
    val resolved: Boolean = false,
) {
    companion object {
        fun from(data: (String) -> String?): DrawnPush? {
            val title = data("title")?.takeIf { it.isNotBlank() } ?: return null
            return DrawnPush(title, data("body").orEmpty(), data("tag"), PushActions.from(data), resolved = data("approvalResolved") != null)
        }
    }
}

/** How a notification button's answer ended; the app words each case and replaces the notification with it. */
sealed interface NotificationAnswer {
    data class Answered(val result: PendingActionResult) : NotificationAnswer

    data class Failed(val decision: PendingActionDecision, val failure: PendingActionFailure) : NotificationAnswer

    /** Sent, but no reply in time: an approval may still be running its tool, so this is not a failure. */
    data class TimedOut(val decision: PendingActionDecision) : NotificationAnswer

    /** Approve reached the app while the device was locked; nothing was sent. */
    data object Locked : NotificationAnswer

    /** Nothing single to answer from the notification (the brief changed): the person opens the brief. */
    data class OpenBrief(val briefId: String) : NotificationAnswer
}

/**
 * Answers a notification's Approve or Deny. The push only says WHICH action was meant: the server authorizes every
 * answer from the access token. A brief is re-fetched and answered only while it holds exactly one decision with an
 * approval, so a stale notification never answers something that moved on. Twin of apps/ios
 * ApprovalNotificationHandler and BriefNotificationHandler (approve and deny only).
 */
class NotificationAnswerer(private val pendingActions: PendingActionApi, private val briefs: BriefApi) {
    suspend fun answer(actions: PushActions, decision: PendingActionDecision): NotificationAnswer {
        val target = when (actions) {
            is PushActions.Approval -> actions.target
            is PushActions.BriefApproval -> {
                val brief = try {
                    briefs.brief(actions.briefId)
                } catch (cancelled: CancellationException) {
                    throw cancelled
                } catch (failure: Exception) {
                    return NotificationAnswer.Failed(decision, failureOf(failure))
                }
                val approval = brief.decisions.singleOrNull()?.approval
                    ?: return NotificationAnswer.OpenBrief(actions.briefId)
                PendingActionTarget(approval.questId, approval.pendingActionTs)
            }
        }
        return when (val outcome = pendingActions.respond(target, decision)) {
            is PendingActionOutcome.Answered -> NotificationAnswer.Answered(outcome.result)
            is PendingActionOutcome.Failed -> NotificationAnswer.Failed(decision, outcome.failure)
        }
    }

    private fun failureOf(failure: Exception): PendingActionFailure = when (failure) {
        is UpgradeRequiredException -> PendingActionFailure.UpgradeRequired
        is IOException -> PendingActionFailure.Offline
        is ApiException -> PendingActionWire.failureFor(failure.status)
        else -> PendingActionFailure.Unavailable
    }
}
