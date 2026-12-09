package com.bike4mind.app.ui

import android.content.ActivityNotFoundException
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ResolveInfo
import android.net.Uri
import android.os.Build
import androidx.browser.customtabs.CustomTabsIntent

/**
 * The default browser, else any installed one; never this app. A plain VIEW intent for a link the manifest claims
 * (verified app links) would resolve back into this app, so links to the web go to a browser by package.
 * Visible through the manifest's <queries>.
 */
internal fun Context.browserPackage(): String? {
    // A URL no app claims, so only browsers answer it.
    val probe = Intent(Intent.ACTION_VIEW, Uri.parse("https://example.com")).addCategory(Intent.CATEGORY_BROWSABLE)
    val default = resolveActivityCompat(probe)?.activityInfo?.packageName
    // "android" is the system chooser, answering when no default browser is set.
    if (default != null && default != "android" && default != packageName) return default
    return queryActivitiesCompat(probe).map { it.activityInfo.packageName }.firstOrNull { it != packageName }
}

private fun Context.resolveActivityCompat(intent: Intent): ResolveInfo? =
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
        packageManager.resolveActivity(intent, PackageManager.ResolveInfoFlags.of(PackageManager.MATCH_DEFAULT_ONLY.toLong()))
    } else {
        @Suppress("DEPRECATION")
        packageManager.resolveActivity(intent, PackageManager.MATCH_DEFAULT_ONLY)
    }

private fun Context.queryActivitiesCompat(intent: Intent): List<ResolveInfo> =
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
        packageManager.queryIntentActivities(intent, PackageManager.ResolveInfoFlags.of(0))
    } else {
        @Suppress("DEPRECATION")
        packageManager.queryIntentActivities(intent, 0)
    }

internal fun openInCustomTab(context: Context, url: String) {
    try {
        val tab = CustomTabsIntent.Builder().build()
        // By package, as MainActivity does: a link the manifest claims would otherwise resolve back into this app.
        tab.intent.setPackage(context.browserPackage() ?: return)
        tab.launchUrl(context, Uri.parse(url))
    } catch (noBrowser: ActivityNotFoundException) {
        // A device with no browser has nowhere to send the link.
    }
}
