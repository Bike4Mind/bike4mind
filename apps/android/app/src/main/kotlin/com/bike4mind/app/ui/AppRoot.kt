package com.bike4mind.app.ui

import android.util.Log
import androidx.activity.compose.BackHandler
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LifecycleEventEffect
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.bike4mind.app.AppGraph
import com.bike4mind.app.B4MApplication
import com.bike4mind.kit.links.Route
import com.bike4mind.kit.shortcuts.ComposeLanding
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.launch

/**
 * Which screen is up. The upgrade screen covers everything while the server refuses this build; the session
 * and tokens are left alone, so a lowered minimum (or the installed update) returns the user where they were.
 */
@Composable
fun AppRoot(
    app: B4MApplication,
    signInError: MutableStateFlow<String?>,
    pendingRoute: StateFlow<Route?>,
    onRouteConsumed: (Route) -> Unit,
    onSignedIn: () -> Unit = {},
) {
    val graph = app.graph.collectAsStateWithLifecycle().value ?: return
    val upgrade by graph.upgradeSignal.notice.collectAsStateWithLifecycle()
    val signedIn by graph.session.isSignedIn.collectAsStateWithLifecycle()
    val onboardingCompleted by app.onboarding.isCompleted.collectAsStateWithLifecycle()
    val deletion by graph.deletionSignal.notice.collectAsStateWithLifecycle()
    var restored by remember(graph) { mutableStateOf(false) }
    // A chat is identified by its session id; NEW_CHAT is a conversation the first message will create.
    var openChat by rememberSaveable(graph) { mutableStateOf<String?>(null) }
    // The composer text a launcher shortcut opened [openChat] with; null for a chat opened any other way.
    var composeDraft by rememberSaveable(graph) { mutableStateOf<String?>(null) }
    // Bumped per shortcut so it always opens a fresh chat screen, even over the same chat.
    var chatLaunch by rememberSaveable(graph) { mutableIntStateOf(0) }
    // A brief id from a push or a link, or LATEST_BRIEF from the chats list.
    var openBrief by rememberSaveable(graph) { mutableStateOf<String?>(null) }
    // The Studio gallery, opened from the chats list.
    var openStudio by rememberSaveable(graph) { mutableStateOf(false) }
    // The artifacts list, opened from the chats list when features.artifacts is on.
    var openArtifacts by rememberSaveable(graph) { mutableStateOf(false) }
    // LAKE_LIST for the data lakes list, or the id of the lake open on top of it.
    var openLakes by rememberSaveable(graph) { mutableStateOf<String?>(null) }
    // SETTINGS or DELETE_ACCOUNT while Settings is up.
    var openSettings by rememberSaveable(graph) { mutableStateOf<String?>(null) }
    // The session a new chat's first message created; [openChat] stays NEW_CHAT so its view models are kept.
    var startedChat by rememberSaveable(graph) { mutableStateOf<String?>(null) }
    // Bumped to reload the chats list showing beside the chat.
    var listRefresh by rememberSaveable(graph) { mutableIntStateOf(0) }
    val route by pendingRoute.collectAsStateWithLifecycle()
    val stores = rememberScreenStores()

    fun showChat(sessionId: String?, draft: String? = null) {
        startedChat = null
        openSettings = null
        openStudio = false
        openArtifacts = false
        openLakes = null
        openBrief = null
        composeDraft = draft
        if (draft != null) chatLaunch++
        openChat = sessionId
    }

    LaunchedEffect(graph) {
        // Left behind by a process that died with a lake file open.
        graph.discardLakeTempFiles()
        graph.session.restore()
        restored = true
    }

    // A sign-out made while offline is finished on the server once the app is back in front, and again when a
    // server switch brings in a graph whose pending revocations have not been tried yet.
    val scope = rememberCoroutineScope()
    fun retryPendingRevocations() {
        scope.launch {
            try {
                graph.session.retryPendingRevocations()
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (failed: Exception) {
                Log.w(TAG, "Retrying pending sign-out revocations failed", failed)
            }
        }
    }
    LifecycleEventEffect(Lifecycle.Event.ON_RESUME) { retryPendingRevocations() }
    LaunchedEffect(graph) { retryPendingRevocations() }

    // A session that ends (a refresh refused, a sign-out elsewhere) drops what belonged to the account. Checked only
    // once restore has settled, so a signed-in cold start keeps the gallery's stale-first cache.
    LaunchedEffect(graph, restored, signedIn) {
        if (restored && !signedIn) graph.onSessionEnded()
    }

    // Push registration follows the session; [onSignedIn] is where the host asks for the notification permission.
    LaunchedEffect(graph, signedIn) {
        if (signedIn) {
            // Someone who got this far never needs the welcome, e.g. a session restored after an upgrade.
            app.onboarding.complete()
            onSignedIn()
            graph.startPush()
            // A cold start resumes before the session is restored, so the foreground refresh found no token.
            graph.refreshWidgets()
        } else {
            graph.push.sessionDidEnd()
            // A new session starts clean; a call that still finds the account pending raises it again.
            graph.deletionSignal.reset()
            startedChat = null
            openSettings = null
            openStudio = false
            openArtifacts = false
            openLakes = null
        }
    }

    // A tapped push or an app link waits here through sign-in, then replaces whatever screen was up.
    LaunchedEffect(graph, restored, signedIn, route) {
        val pending = route ?: return@LaunchedEffect
        if (!restored || !signedIn) return@LaunchedEffect
        when (pending) {
            Route.Sessions -> showChat(null)
            is Route.Session -> showChat(pending.sessionId)
            is Route.Brief -> {
                showChat(null)
                openBrief = pending.briefId
            }
            Route.LatestBrief -> {
                showChat(null)
                openBrief = LATEST_BRIEF
            }
            Route.Studio -> {
                showChat(null)
                openStudio = true
            }
            Route.Settings -> {
                showChat(null)
                openSettings = SETTINGS
            }
            Route.Lakes -> {
                showChat(null)
                openLakes = LAKE_LIST
            }
            is Route.Lake -> {
                showChat(null)
                openLakes = pending.lakeId
            }
            is Route.Compose -> when (val landing = ComposeLanding.of(pending) { graph.sessions.list(limit = 1).sessions.firstOrNull()?.id }) {
                is ComposeLanding.Chat -> showChat(landing.sessionId ?: NEW_CHAT, landing.draft)
                ComposeLanding.Sessions -> showChat(null)
            }
            // MainActivity opens web routes itself; one never waits here.
            is Route.Web -> Unit
        }
        onRouteConsumed(pending)
    }

    // The upgrade screen leaves the current screen's view models alone, so the user returns to them intact.
    ProvideWidthClass {
        val twoPane = LocalWidthClass.current == WidthClass.Expanded
        val accountScreenUp = !signedIn || deletion != null
        val live = liveSlots(
            holding = upgrade != null || !restored,
            accountScreenUp = accountScreenUp,
            overlayUp = openSettings != null || openBrief != null || openArtifacts || openLakes != null || openStudio,
            twoPane = twoPane,
            chatOpen = openChat != null,
        )
        SideEffect { live?.let(stores::retainOnly) }
        // Like the view models, the next account never sees this one's draft or search.
        val panes = rememberPaneState(owner = graph.environment.baseUrl, forget = live != null && accountScreenUp)

        @Composable
        fun Sessions() = ScreenScope(key = Screen.Sessions(graph)) {
            SessionListScreen(
                graph = graph,
                onOpen = { if (it != startedChatShown(openChat, startedChat)) showChat(it) },
                onNewChat = {
                    chatLaunch++
                    showChat(NEW_CHAT)
                },
                onOpenBrief = { openBrief = LATEST_BRIEF },
                onOpenStudio = { openStudio = true },
                onOpenArtifacts = { openArtifacts = true },
                onOpenLakes = { openLakes = LAKE_LIST },
                onOpenSettings = { openSettings = SETTINGS },
                selectedId = if (twoPane) openChat?.takeUnless { it == NEW_CHAT } ?: startedChatShown(openChat, startedChat) else null,
                refreshSignal = listRefresh,
            )
        }

        // The chat is always in the detail slot, so moving between one pane and two keeps its view models.
        @Composable
        fun Chat(chat: String) = ScreenScope(key = Screen.Chat(graph, chat, chatLaunch), slot = PaneSlot.Detail) {
            // Keyed like the screen so its saved composer text starts over too.
            key(chat, chatLaunch) {
                BackHandler { showChat(null) }
                ChatScreen(
                    graph = graph,
                    sessionId = chat.takeUnless { it == NEW_CHAT },
                    onBack = { showChat(null) },
                    composeDraft = composeDraft,
                    showBack = !twoPane,
                    onSessionStarted = {
                        startedChat = it
                        listRefresh++
                    },
                )
            }
        }

        val shownChat = openChat
        when {
            upgrade != null -> UpgradeScreen(minimumVersion = upgrade?.minimumVersion, recheck = graph::recheckUpgrade)
            !restored -> Unit
            !signedIn && !onboardingCompleted -> OnboardingScreen(onFinish = app.onboarding::complete)
            !signedIn -> ScreenScope(key = Screen.SignIn(graph)) {
                SignInScreen(app = app, graph = graph, signInError = signInError)
            }
            deletion != null -> ScreenScope(key = Screen.Restore(graph)) {
                AccountRestoreScreen(graph = graph, scheduledFor = deletion?.scheduledFor)
            }
            openSettings == DELETE_ACCOUNT -> ScreenScope(key = Screen.DeleteAccount(graph)) {
                BackHandler { openSettings = SETTINGS }
                DeleteAccountScreen(graph = graph, onBack = { openSettings = SETTINGS })
            }
            openSettings == SETTINGS -> ScreenScope(key = Screen.Settings(graph)) {
                BackHandler { openSettings = null }
                SettingsRoute(graph = graph, onBack = { openSettings = null }, onDeleteAccount = { openSettings = DELETE_ACCOUNT })
            }
            openBrief != null -> ScreenScope(key = Screen.Brief(graph, openBrief)) {
                BackHandler { openBrief = null }
                BriefScreen(
                    graph = graph,
                    briefId = openBrief.takeUnless { it == LATEST_BRIEF },
                    onBack = { openBrief = null },
                    onOpenSession = { showChat(it) },
                )
            }
            openArtifacts -> ScreenScope(key = Screen.Artifacts(graph)) {
                BackHandler { openArtifacts = false }
                ArtifactListScreen(graph = graph, onBack = { openArtifacts = false })
            }
            openLakes != null -> ScreenScope(key = Screen.Lakes(graph)) {
                val closeLakes = {
                    openLakes = null
                    graph.discardLakeTempFiles()
                }
                BackHandler(onBack = closeLakes)
                LakeListScreen(
                    graph = graph,
                    openLakeId = openLakes?.takeIf { it != LAKE_LIST },
                    onOpenLake = { openLakes = it ?: LAKE_LIST },
                    onBack = closeLakes,
                )
            }
            openStudio -> ScreenScope(key = Screen.Studio(graph)) {
                BackHandler { openStudio = false }
                MediaGalleryScreen(graph = graph, onBack = { openStudio = false })
            }
            else -> panes.Panes {
                ListDetailLayout(twoPane = twoPane, list = { Sessions() }, detail = shownChat?.let { chat -> { Chat(chat) } })
            }
        }
    }
}

/** Screen identities for [ScreenScope]; the graph is part of each, so a server switch starts fresh. */
private sealed interface Screen {
    data class SignIn(val graph: AppGraph) : Screen
    data class Chat(val graph: AppGraph, val chat: String?, val launch: Int) : Screen
    data class Brief(val graph: AppGraph, val brief: String?) : Screen
    data class Sessions(val graph: AppGraph) : Screen
    data class Settings(val graph: AppGraph) : Screen
    data class Studio(val graph: AppGraph) : Screen
    data class Artifacts(val graph: AppGraph) : Screen
    data class Lakes(val graph: AppGraph) : Screen
    data class DeleteAccount(val graph: AppGraph) : Screen
    data class Restore(val graph: AppGraph) : Screen
}

private const val TAG = "B4MAuth"
internal const val NEW_CHAT = ""
private const val LATEST_BRIEF = ""
private const val LAKE_LIST = ""
private const val SETTINGS = "settings"
private const val DELETE_ACCOUNT = "delete-account"

// The session a new chat's first message created counts only while that new chat is still the one open.
internal fun startedChatShown(openChat: String?, startedChat: String?): String? = startedChat.takeIf { openChat == NEW_CHAT }
