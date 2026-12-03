package com.bike4mind.app.ui

import androidx.annotation.StringRes
import com.bike4mind.app.R
import com.bike4mind.kit.approvals.PendingActionFailure

/** Shared by the chat's approval card and the notification buttons (push/PushNotifications), so both say the same. */
@StringRes
internal fun PendingActionFailure.messageRes(): Int = when (this) {
    PendingActionFailure.Replaced -> R.string.approval_failed_replaced
    PendingActionFailure.Expired -> R.string.approval_failed_expired
    PendingActionFailure.AlreadyResolved -> R.string.approval_failed_already_answered
    PendingActionFailure.NotFound -> R.string.approval_failed_not_found
    PendingActionFailure.Unavailable, is PendingActionFailure.Refused -> R.string.approval_failed_unavailable
    PendingActionFailure.Offline -> R.string.approval_failed_offline
    PendingActionFailure.RateLimited -> R.string.approval_failed_rate_limited
    PendingActionFailure.ServerError -> R.string.approval_failed_server
    PendingActionFailure.SignedOut -> R.string.approval_failed_signed_out
    PendingActionFailure.UpgradeRequired -> R.string.approval_failed_upgrade
}
