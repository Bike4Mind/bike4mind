package com.bike4mind.app.widgets

import android.content.Context
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.net.Uri
import android.text.format.DateUtils
import androidx.annotation.StringRes
import androidx.compose.runtime.Composable
import androidx.glance.GlanceId
import androidx.glance.GlanceModifier
import androidx.glance.GlanceTheme
import androidx.glance.Image
import androidx.glance.ImageProvider
import androidx.glance.LocalContext
import androidx.glance.action.clickable
import androidx.glance.appwidget.GlanceAppWidget
import androidx.glance.appwidget.GlanceAppWidgetReceiver
import androidx.glance.appwidget.action.actionStartActivity
import androidx.glance.appwidget.cornerRadius
import androidx.glance.appwidget.provideContent
import androidx.glance.appwidget.updateAll
import androidx.glance.background
import androidx.glance.layout.Alignment
import androidx.glance.layout.Box
import androidx.glance.layout.Column
import androidx.glance.layout.ContentScale
import androidx.glance.layout.Spacer
import androidx.glance.layout.fillMaxSize
import androidx.glance.layout.fillMaxWidth
import androidx.glance.layout.height
import androidx.glance.layout.padding
import androidx.glance.preview.ExperimentalGlancePreviewApi
import androidx.glance.preview.Preview
import androidx.glance.semantics.contentDescription
import androidx.glance.semantics.semantics
import androidx.glance.text.FontWeight
import androidx.glance.text.Text
import androidx.glance.text.TextStyle
import com.bike4mind.app.MainActivity
import com.bike4mind.app.R
import com.bike4mind.app.ui.BrandTokens
import com.bike4mind.app.ui.Spacing
import com.bike4mind.kit.credits.CreditsController
import com.bike4mind.kit.links.DeepLinkRouter
import com.bike4mind.kit.widgets.CreditsDisplay
import com.bike4mind.kit.widgets.FileWidgetSnapshotStore
import com.bike4mind.kit.widgets.LatestGenerationDisplay
import com.bike4mind.kit.widgets.PendingDecisionsDisplay
import com.bike4mind.kit.widgets.RunningAgentsDisplay
import com.bike4mind.kit.widgets.WidgetDisplays
import com.bike4mind.kit.widgets.WidgetKind
import com.bike4mind.kit.widgets.WidgetSnapshotStore
import com.bike4mind.kit.widgets.WidgetUpdater
import java.io.File
import java.math.BigDecimal
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/**
 * The home-screen widgets: the latest generated image, the credit balance, running agents and decisions waiting.
 * Each reads the snapshot the app writes (kit/widgets) and never calls the server. A tap opens the matching screen
 * through the app links MainActivity already routes. Twin of apps/ios Widgets.
 */
object HomeWidgets {
    /** One snapshot per install; sign-out deletes it (AppGraph.onSessionEnded). */
    fun store(context: Context): WidgetSnapshotStore = FileWidgetSnapshotStore(File(context.applicationContext.filesDir, "widgets"))

    fun widget(kind: WidgetKind): GlanceAppWidget = when (kind) {
        WidgetKind.LATEST_GENERATION -> LatestGenerationWidget()
        WidgetKind.CREDITS -> CreditsWidget()
        WidgetKind.RUNNING_AGENTS -> RunningAgentsWidget()
        WidgetKind.PENDING_DECISIONS -> PendingDecisionsWidget()
    }

    /** The same https links DeepLinkRouter routes, so a widget needs no scheme of its own. */
    internal fun link(context: Context, path: String): Intent =
        Intent(Intent.ACTION_VIEW, Uri.parse("https://${DeepLinkRouter.APP_HOST}/$path"), context, MainActivity::class.java)

    internal fun openApp(context: Context): Intent = Intent(context, MainActivity::class.java)

    internal suspend fun displays(context: Context): Pair<WidgetDisplays, WidgetSnapshotStore> = withContext(Dispatchers.IO) {
        val store = store(context)
        WidgetDisplays(store.load(), System.currentTimeMillis()) to store
    }
}

/** Redraws the widgets whose data changed. */
class GlanceWidgetUpdater(context: Context) : WidgetUpdater {
    private val appContext = context.applicationContext
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)

    override fun update(kinds: Set<WidgetKind>) {
        scope.launch { kinds.forEach { HomeWidgets.widget(it).updateAll(appContext) } }
    }
}

class LatestGenerationWidget : GlanceAppWidget() {
    override suspend fun provideGlance(context: Context, id: GlanceId) {
        val (displays, store) = HomeWidgets.displays(context)
        val display = displays.latestGeneration()
        val thumbnail = (display as? LatestGenerationDisplay.Image)?.thumbnailFileName?.let { name ->
            withContext(Dispatchers.IO) { store.thumbnail(name)?.let { BitmapFactory.decodeFile(it.path) } }
        }
        provideContent { GlanceTheme { LatestGenerationContent(display, thumbnail) } }
    }
}

class CreditsWidget : GlanceAppWidget() {
    override suspend fun provideGlance(context: Context, id: GlanceId) {
        val display = HomeWidgets.displays(context).first.credits()
        provideContent { GlanceTheme { CreditsContent(display) } }
    }
}

class RunningAgentsWidget : GlanceAppWidget() {
    override suspend fun provideGlance(context: Context, id: GlanceId) {
        val display = HomeWidgets.displays(context).first.runningAgents()
        provideContent { GlanceTheme { RunningAgentsContent(display) } }
    }
}

class PendingDecisionsWidget : GlanceAppWidget() {
    override suspend fun provideGlance(context: Context, id: GlanceId) {
        val display = HomeWidgets.displays(context).first.pendingDecisions()
        provideContent { GlanceTheme { PendingDecisionsContent(display) } }
    }
}

class LatestGenerationWidgetReceiver : GlanceAppWidgetReceiver() {
    override val glanceAppWidget: GlanceAppWidget = LatestGenerationWidget()
}

class CreditsWidgetReceiver : GlanceAppWidgetReceiver() {
    override val glanceAppWidget: GlanceAppWidget = CreditsWidget()
}

class RunningAgentsWidgetReceiver : GlanceAppWidgetReceiver() {
    override val glanceAppWidget: GlanceAppWidget = RunningAgentsWidget()
}

class PendingDecisionsWidgetReceiver : GlanceAppWidgetReceiver() {
    override val glanceAppWidget: GlanceAppWidget = PendingDecisionsWidget()
}

@Composable
internal fun LatestGenerationContent(display: LatestGenerationDisplay, thumbnail: Bitmap?, modifier: GlanceModifier = GlanceModifier) {
    val context = LocalContext.current
    when (display) {
        LatestGenerationDisplay.Placeholder -> Placeholder(R.string.widget_latest_title, R.string.widget_latest_placeholder, modifier)
        is LatestGenerationDisplay.Image -> WidgetCard(HomeWidgets.link(context, "media"), modifier, padded = thumbnail == null) {
            if (thumbnail != null) {
                Box(contentAlignment = Alignment.BottomStart, modifier = GlanceModifier.fillMaxSize()) {
                    Image(
                        provider = ImageProvider(thumbnail),
                        contentDescription = context.getString(R.string.widget_latest_image, display.title),
                        contentScale = ContentScale.Crop,
                        modifier = GlanceModifier.fillMaxSize(),
                    )
                }
            } else {
                Label(R.string.widget_latest_title)
                Spacer(GlanceModifier.height(Spacing.xs))
                Text(display.title, maxLines = 3, style = TextStyle(color = GlanceTheme.colors.onSurface, fontSize = BrandTokens.Typography.Size.md))
            }
        }
    }
}

@Composable
internal fun CreditsContent(display: CreditsDisplay, modifier: GlanceModifier = GlanceModifier) {
    val context = LocalContext.current
    when (display) {
        CreditsDisplay.Placeholder -> Placeholder(R.string.widget_credits_title, R.string.widget_credits_placeholder, modifier)
        is CreditsDisplay.Balance -> WidgetCard(HomeWidgets.link(context, "settings"), modifier) {
            Label(R.string.widget_credits_title)
            Spacer(GlanceModifier.height(Spacing.xs))
            Big(CreditsController.formatted(BigDecimal.valueOf(display.balance)))
            if (display.stale) {
                Detail(context.getString(R.string.widget_as_of, DateUtils.getRelativeTimeSpanString(display.observedAtMs)))
            }
        }
    }
}

@Composable
internal fun RunningAgentsContent(display: RunningAgentsDisplay, modifier: GlanceModifier = GlanceModifier) {
    val context = LocalContext.current
    when (display) {
        RunningAgentsDisplay.Placeholder -> Placeholder(R.string.widget_agents_title, R.string.widget_agents_placeholder, modifier)
        is RunningAgentsDisplay.Stale -> WidgetCard(HomeWidgets.link(context, "sessions"), modifier) {
            Label(R.string.widget_agents_title)
            Spacer(GlanceModifier.height(Spacing.xs))
            Detail(context.getString(R.string.widget_agents_stale))
        }
        RunningAgentsDisplay.Idle -> WidgetCard(HomeWidgets.link(context, "sessions"), modifier) {
            Label(R.string.widget_agents_title)
            Spacer(GlanceModifier.height(Spacing.xs))
            Detail(context.getString(R.string.widget_agents_idle))
        }
        is RunningAgentsDisplay.Active -> WidgetCard(HomeWidgets.link(context, "sessions/${display.sessionId}"), modifier) {
            Label(R.string.widget_agents_title)
            Spacer(GlanceModifier.height(Spacing.xs))
            Big(context.resources.getQuantityString(R.plurals.widget_agents_running, display.count, display.count))
            Detail(display.title.ifEmpty { context.getString(R.string.widget_agents_untitled) })
            if (display.needsUser) Detail(context.getString(R.string.widget_agents_needs_you), emphasis = true)
        }
    }
}

@Composable
internal fun PendingDecisionsContent(display: PendingDecisionsDisplay, modifier: GlanceModifier = GlanceModifier) {
    val context = LocalContext.current
    when (display) {
        PendingDecisionsDisplay.Placeholder -> Placeholder(R.string.widget_decisions_title, R.string.widget_decisions_placeholder, modifier)
        is PendingDecisionsDisplay.Count -> WidgetCard(HomeWidgets.link(context, "briefs"), modifier) {
            Label(R.string.widget_decisions_title)
            Spacer(GlanceModifier.height(Spacing.xs))
            Big(display.count.toString())
            Detail(context.getString(R.string.widget_decisions_waiting))
        }
    }
}

/** No snapshot yet (first run, or signed out): a tap opens the app, which writes one. */
@Composable
private fun Placeholder(@StringRes title: Int, @StringRes message: Int, modifier: GlanceModifier) {
    val context = LocalContext.current
    WidgetCard(HomeWidgets.openApp(context), modifier) {
        Label(title)
        Spacer(GlanceModifier.height(Spacing.xs))
        Detail(context.getString(message))
    }
}

@Composable
private fun WidgetCard(open: Intent, modifier: GlanceModifier, padded: Boolean = true, content: @Composable () -> Unit) {
    Column(
        modifier = modifier
            .fillMaxSize()
            .cornerRadius(BrandTokens.Radius.lg)
            .background(GlanceTheme.colors.widgetBackground)
            .clickable(actionStartActivity(open))
            .let { if (padded) it.padding(Spacing.m) else it },
    ) { content() }
}

@Composable
private fun Label(@StringRes text: Int) {
    Text(
        LocalContext.current.getString(text),
        maxLines = 1,
        style = TextStyle(color = GlanceTheme.colors.primary, fontSize = BrandTokens.Typography.Size.sm, fontWeight = FontWeight.Medium),
    )
}

@Composable
private fun Big(text: String) {
    Text(
        text,
        maxLines = 1,
        style = TextStyle(color = GlanceTheme.colors.onSurface, fontSize = BrandTokens.Typography.Size.xl2, fontWeight = FontWeight.Bold),
        modifier = GlanceModifier.fillMaxWidth().semantics { contentDescription = text },
    )
}

@Composable
private fun Detail(text: String, emphasis: Boolean = false) {
    Text(
        text,
        maxLines = 2,
        style = TextStyle(
            color = if (emphasis) GlanceTheme.colors.error else GlanceTheme.colors.onSurfaceVariant,
            fontSize = BrandTokens.Typography.Size.sm,
            fontWeight = if (emphasis) FontWeight.Medium else FontWeight.Normal,
        ),
    )
}

/** A two-by-two cell widget, in dp. */
private const val PREVIEW_SIZE = 160

@OptIn(ExperimentalGlancePreviewApi::class)
@Preview(widthDp = PREVIEW_SIZE, heightDp = PREVIEW_SIZE)
@Composable
private fun CreditsPreview() {
    GlanceTheme { CreditsContent(CreditsDisplay.Balance(31667.4, 0, stale = false)) }
}

@OptIn(ExperimentalGlancePreviewApi::class)
@Preview(widthDp = PREVIEW_SIZE, heightDp = PREVIEW_SIZE)
@Composable
private fun RunningAgentsPreview() {
    GlanceTheme { RunningAgentsContent(RunningAgentsDisplay.Active(2, "Plan the offsite", needsUser = true, sessionId = "s1")) }
}

@OptIn(ExperimentalGlancePreviewApi::class)
@Preview(widthDp = PREVIEW_SIZE, heightDp = PREVIEW_SIZE)
@Composable
private fun PendingDecisionsPreview() {
    GlanceTheme { PendingDecisionsContent(PendingDecisionsDisplay.Count(3)) }
}

@OptIn(ExperimentalGlancePreviewApi::class)
@Preview(widthDp = PREVIEW_SIZE, heightDp = PREVIEW_SIZE)
@Composable
private fun PlaceholderPreview() {
    GlanceTheme { LatestGenerationContent(LatestGenerationDisplay.Placeholder, thumbnail = null) }
}
