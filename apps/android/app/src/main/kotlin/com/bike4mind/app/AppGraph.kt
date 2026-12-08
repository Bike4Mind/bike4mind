package com.bike4mind.app

import android.content.Context
import android.os.Build
import android.util.Log
import androidx.core.app.NotificationManagerCompat
import com.bike4mind.app.calendar.BusyBlockPermissionStore
import com.bike4mind.app.calendar.BusyBlockSyncWorker
import com.bike4mind.app.calendar.CalendarBusyBlockReader
import com.bike4mind.app.capture.MediaAudioRecorder
import com.bike4mind.app.media.MediaGallerySaver
import com.bike4mind.app.media.MediaImageLoader
import com.bike4mind.app.media.downloadStorageFile
import com.bike4mind.app.push.AgentRunNotifications
import com.bike4mind.app.push.FcmClient
import com.bike4mind.app.push.SharedPreferencesPushTokenMemory
import com.bike4mind.app.storage.KeystoreTokenStore
import com.bike4mind.client.apis.AIApi
import com.bike4mind.client.apis.AccountApi
import com.bike4mind.client.apis.ArtifactsApi
import com.bike4mind.client.apis.SessionsApi
import com.bike4mind.client.models.GetClientConfigResponse200
import com.bike4mind.kit.account.AccountDeletionController
import com.bike4mind.kit.account.AccountDeletionSignal
import com.bike4mind.kit.account.AccountProfile
import com.bike4mind.kit.account.AccountRestoreController
import com.bike4mind.kit.account.AccountWire
import com.bike4mind.kit.account.SettingsController
import com.bike4mind.kit.account.StepUpController
import com.bike4mind.kit.account.StepUpWire
import com.bike4mind.kit.agents.AgentRunMonitor
import com.bike4mind.kit.agents.AgentRunService
import com.bike4mind.kit.agents.AgentRunWire
import com.bike4mind.kit.approvals.PendingActionWire
import com.bike4mind.kit.capture.CaptureEngine
import com.bike4mind.kit.capture.CaptureJobStore
import com.bike4mind.kit.capture.CaptureWire
import com.bike4mind.kit.capture.ComposerAttachments
import com.bike4mind.kit.capture.TranscriptionWire
import com.bike4mind.kit.capture.TurnSender
import com.bike4mind.kit.capture.VoiceDictation
import com.bike4mind.kit.artifacts.ArtifactDetailController
import com.bike4mind.kit.artifacts.ArtifactDocuments
import com.bike4mind.kit.artifacts.ArtifactListController
import com.bike4mind.kit.artifacts.ArtifactsRepository
import com.bike4mind.kit.auth.AuthApi
import com.bike4mind.kit.auth.AuthSession
import com.bike4mind.kit.auth.AuthorizationRequest
import com.bike4mind.kit.auth.AuthorizationResult
import com.bike4mind.kit.auth.OAuthConfiguration
import com.bike4mind.kit.auth.TokenStore
import com.bike4mind.kit.briefs.BriefController
import com.bike4mind.kit.briefs.BriefWire
import com.bike4mind.kit.briefs.BusyBlockBriefController
import com.bike4mind.kit.briefs.BusyBlockSyncer
import com.bike4mind.kit.briefs.BusyBlocksWire
import com.bike4mind.kit.chat.ChatController
import com.bike4mind.kit.chat.ChatSendWire
import com.bike4mind.kit.chat.LiveChatBackend
import com.bike4mind.kit.credits.CreditsController
import com.bike4mind.kit.environment.ServerEnvironment
import com.bike4mind.kit.media.FileMediaListCache
import com.bike4mind.kit.media.LineageController
import com.bike4mind.kit.media.MediaDetailController
import com.bike4mind.kit.media.MediaExportController
import com.bike4mind.kit.media.MediaExporter
import com.bike4mind.kit.media.MediaFirstPageStore
import com.bike4mind.kit.media.MediaGalleryController
import com.bike4mind.kit.media.MediaItem
import com.bike4mind.kit.media.MediaWire
import com.bike4mind.kit.networking.B4MTransport
import com.bike4mind.kit.networking.ClientIdentity
import com.bike4mind.kit.networking.ClientUpgradeSignal
import com.bike4mind.kit.networking.UpgradeRequiredException
import com.bike4mind.kit.networking.requireBody
import com.bike4mind.kit.obligations.ObligationHandoffController
import com.bike4mind.kit.obligations.ObligationsWire
import com.bike4mind.kit.push.NotificationAnswerer
import com.bike4mind.kit.push.PushRegistrationCoordinator
import com.bike4mind.kit.push.PushTokenWire
import com.bike4mind.kit.realtime.RealtimeConnection
import com.bike4mind.kit.sessions.SessionsRepository
import com.bike4mind.kit.studio.FileGenerationStore
import com.bike4mind.kit.studio.GenerationTracker
import com.bike4mind.kit.studio.PhotoUploader
import com.bike4mind.kit.studio.RegionEditController
import com.bike4mind.kit.studio.SceneComposerController
import com.bike4mind.kit.studio.SceneDraft
import com.bike4mind.kit.studio.StudioCreateController
import com.bike4mind.kit.studio.StudioModelCatalog
import com.bike4mind.kit.studio.StudioWire
import io.ktor.client.HttpClient
import io.ktor.client.engine.HttpClientEngine
import io.ktor.client.engine.okhttp.OkHttp
import io.ktor.client.plugins.websocket.WebSockets
import java.io.File
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.withContext

/**
 * Every long-lived object, wired once per server. Twin of apps/ios Bike4Mind/AppModel.swift: the screens get
 * what they need from here and never build HTTP clients of their own.
 */
internal class AppGraphAuthOverrides(
    val engine: HttpClientEngine,
    val tokenStore: TokenStore,
    val nowMillis: () -> Long = System::currentTimeMillis,
    val unregisterPush: suspend () -> Unit,
)

class AppGraph internal constructor(
    context: Context,
    val environment: ServerEnvironment,
    private val authOverrides: AppGraphAuthOverrides?,
) {
    constructor(context: Context, environment: ServerEnvironment) : this(context, environment, null)
    private val appContext = context.applicationContext
    private val identity = ClientIdentity.android(BuildConfig.VERSION_NAME)
    val upgradeSignal = ClientUpgradeSignal()

    /** Raised by any call while the account waits to be deleted; AppRoot shows the restore screen. */
    val deletionSignal = AccountDeletionSignal()

    private val engine = authOverrides?.engine ?: OkHttp.create()

    // Sign-in calls carry the identity (so the version gate covers them) but never a bearer token: a refresh
    // sent through the authenticated client would answer its own 401 with another refresh.
    private val authHttp = HttpClient(engine) { B4MTransport(identity, upgradeSignal, tokens = null).install(this) }
    private val authApi = AuthApi(environment, authHttp)
    private val tokenStore: TokenStore = authOverrides?.tokenStore ?: KeystoreTokenStore(context)
    val session = AuthSession(authApi, tokenStore, authOverrides?.nowMillis ?: System::currentTimeMillis)

    private val transport = B4MTransport(identity, upgradeSignal, session, deletionSignal)
    private val http = HttpClient(engine) {
        install(WebSockets)
        transport.install(this)
    }

    private val accountApi = AccountApi(environment.baseUrl, engine) { transport.install(it) }
    val sessions = SessionsRepository(
        SessionsApi(environment.baseUrl, engine) { transport.install(it) },
        AIApi(environment.baseUrl, engine) { transport.install(it) },
    )
    private val artifacts = ArtifactsRepository(ArtifactsApi(environment.baseUrl, engine) { transport.install(it) })
    private val briefs = BriefWire(environment, http)
    private val busyBlocks = BusyBlocksWire(environment, http)
    val busyBlockPermissions = BusyBlockPermissionStore(appContext)

    /** Pushes calendar busy times while busy-block briefs are on; run on foreground and by calendar/BusyBlockSyncWorker. */
    val busyBlockSyncer = BusyBlockSyncer(busyBlocks, CalendarBusyBlockReader(appContext, busyBlockPermissions))
    private val media = MediaWire(environment, http)

    /** Page 1 of the Studio gallery per filter, kept on disk so the gallery opens stale-first. */
    private val mediaFirstPages = MediaFirstPageStore(
        media,
        FileMediaListCache(File(context.cacheDir, "media"), environment) { message, failure -> Log.w("B4MMedia", message, failure) },
    )
    private val account = AccountWire(environment, http) { session.accessToken()?.let(AccountProfile::userId) }
    private val stepUp = StepUpWire(environment, http)
    private val chatSend = ChatSendWire(environment, http)
    private val pendingActions = PendingActionWire(environment, http)
    private val chatBackend = LiveChatBackend(
        sessions,
        chatSend,
        RealtimeConnection(environment, http),
        pendingActions,
    )

    /** Answers a notification's Approve or Deny (push/NotificationActionReceiver). */
    val notificationAnswers = NotificationAnswerer(pendingActions, briefs)

    // Agent runs outlive the chat that started them, so they are followed from this scope, not a screen's.
    private val agentRunScope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val agentRunApi = AgentRunWire(environment, http)
    private val agentRunNotifications = AgentRunNotifications(appContext)
    private val agentRunMonitor = AgentRunMonitor(agentRunApi, agentRunNotifications, agentRunScope)
    private val agentRuns = AgentRunService(agentRunApi, agentRunNotifications, agentRunMonitor)

    // Presigned storage URLs carry their own signature; a bearer token or the identity headers would break it.
    private val storageHttp = HttpClient(engine)

    /** Gallery tiles and full images, fetched from presigned storage URLs through [storageHttp]. */
    val mediaImages = MediaImageLoader(storageHttp, File(context.cacheDir, "media-thumbnails"), environment)
    private val captureWire = CaptureWire(environment, http, storageHttp)

    /** Uploads a photo for Studio to start a video from. */
    val photos = PhotoUploader(captureWire, media)
    private val transcription = TranscriptionWire(environment, http, storageHttp)
    private val obligations = ObligationsWire(environment, http)

    /** One "Hand to assistant" run for a scanned bill. */
    fun obligationHandoff() = ObligationHandoffController(captureWire, obligations)

    /** Shares from other apps, run by app/capture/CaptureWorker. One queue per server, like the tokens. */
    val capture = CaptureEngine(
        CaptureJobStore(File(context.filesDir, "capture/" + environment.host)),
        captureWire,
        TurnSender { message, sessionId, fileIds -> chatSend.send(message, sessionId, fileIds) },
    )

    /** Registers this install's FCM token with the server while signed in and notifications are allowed. */
    val push = PushRegistrationCoordinator(
        PushTokenWire(environment, http),
        SharedPreferencesPushTokenMemory(context),
        BuildConfig.VERSION_NAME,
    ) { message, failure -> Log.w("B4MPush", message, failure) }

    val oauth = OAuthConfiguration.forEnvironment(environment)
    private val pendingSignIn = PendingSignInStore(context)

    fun chat(sessionId: String?, scope: CoroutineScope) = ChatController(sessionId, chatBackend, scope, agentRuns = agentRuns)

    fun composerAttachments(scope: CoroutineScope) = ComposerAttachments(captureWire, scope)

    fun dictation(scope: CoroutineScope) =
        VoiceDictation(MediaAudioRecorder(appContext), transcription, scope) { message, failure -> Log.w("B4MCapture", message, failure) }

    /** [briefId] null shows the latest brief. */
    fun brief(briefId: String?, scope: CoroutineScope) = BriefController(briefs, briefId, scope)

    fun busyBlockBrief(scope: CoroutineScope) =
        BusyBlockBriefController(busyBlocks, busyBlockSyncer, scope) { enabled -> BusyBlockSyncWorker.follow(appContext, enabled) }

    fun artifactList(scope: CoroutineScope) = ArtifactListController(artifacts, scope)

    fun artifactDetail(id: String, scope: CoroutineScope) = ArtifactDetailController(id, artifacts, scope)

    /** The artifact in the web app, for the types (and the moments) the native viewer cannot draw. */
    fun artifactFullVersionUrl(id: String): String = ArtifactDocuments.fullVersionUrl(environment, id)

    fun mediaGallery(scope: CoroutineScope) = MediaGalleryController(media, mediaFirstPages, scope)

    fun mediaDetail(item: MediaItem, scope: CoroutineScope) = MediaDetailController(item, media, scope)

    val mediaGallerySaver = MediaGallerySaver(appContext)

    /** xml/capture_paths.xml shares this folder with the share sheet. */
    private val mediaExports = File(appContext.cacheDir, "exports")

    fun mediaExport(scope: CoroutineScope) = MediaExportController(
        MediaExporter(media, { url, target -> downloadStorageFile(storageHttp, url, target) }, mediaExports),
        mediaGallerySaver::save,
        scope,
    )

    fun lineage(fileId: String, scope: CoroutineScope) = LineageController(fileId, media, scope)

    private val studio = StudioWire(environment, http)

    // Generations outlive the Studio screen that started them, so they are followed from this scope.
    private val studioScope = CoroutineScope(SupervisorJob() + Dispatchers.IO)

    /** The Studio model lists for this account, kept for the session. */
    private val studioModels = StudioModelCatalog(studio::models, { session.accessToken()?.let(AccountProfile::userId) })

    /** What Studio is making; resumed when Studio opens, one store per server like the tokens. */
    val generations = GenerationTracker(studio, FileGenerationStore(File(appContext.filesDir, "studio"), environment), studioScope)

    fun studioCreate(scope: CoroutineScope) = StudioCreateController(studio, studioModels, generations, scope)

    fun regionEdit(item: MediaItem, scope: CoroutineScope) = RegionEditController(item, studio, generations, scope)

    fun sceneComposer(draft: SceneDraft, scope: CoroutineScope) = SceneComposerController(draft, studio, media, generations, scope)

    /**
     * The session ended: queued shares belong to the account that made them, and the next account must never see
     * this one's gallery, from memory or disk, and its calendar trigger must never write to the next account.
     */
    suspend fun onSessionEnded() {
        val generationReset = generations.beginReset()
        BusyBlockSyncWorker.endSession(appContext, busyBlockSyncer::reset)
        capture.discardAll()
        mediaFirstPages.invalidate()
        studioModels.invalidate()
        generationReset.await()
        mediaImages.clear()
        withContext(Dispatchers.IO) { mediaExports.deleteRecursively() }
    }

    fun settings(scope: CoroutineScope) = SettingsController(account, scope)

    fun credits(scope: CoroutineScope) = CreditsController({ accountApi.getCreditBalance().requireBody().balance }, scope)

    fun accountDeletion(scope: CoroutineScope) = AccountDeletionController(account, scope, ::endSessionAfterDeletion)

    /** [onVerified] retries what the step-up gate refused. */
    fun stepUp(scope: CoroutineScope, onVerified: () -> Unit) =
        StepUpController(stepUp, scope, onVerified = onVerified, onSessionEnded = ::endSessionLocally)

    fun accountRestore(scope: CoroutineScope) = AccountRestoreController(account, scope) { deletionSignal.reset() }

    /** Feature flags, limits and the model list for this user (`GET /api/v1/client-config`). */
    suspend fun clientConfig(): GetClientConfigResponse200 = accountApi.getClientConfig().requireBody()

    /**
     * Asks the server again whether this build is still refused ("Try again"). Only an answer without a 426
     * clears the refusal; any other failure is still an answer from a server that let the build through.
     */
    suspend fun recheckUpgrade() {
        try {
            accountApi.getClientConfig()
        } catch (refused: UpgradeRequiredException) {
            return
        } catch (offline: java.io.IOException) {
            return
        }
        upgradeSignal.clear()
    }

    /** Call when a session becomes active. A build without FCM config never gets a token and registers nothing. */
    suspend fun startPush() {
        push.onNotificationsAllowed(NotificationManagerCompat.from(appContext).areNotificationsEnabled())
        push.sessionDidStart()
        FcmClient.currentToken(appContext)?.let { push.onDeviceToken(it) }
    }

    fun beginSignIn(): String {
        val request = AuthorizationRequest(environment, oauth)
        pendingSignIn.save(request.verifier, request.state)
        return request.url
    }

    /** False when [callbackUri] belongs to no sign-in this app started (a stale or foreign link). */
    suspend fun completeSignIn(callbackUri: String): SignInOutcome {
        val pending = pendingSignIn.load() ?: return SignInOutcome.Ignored
        val request = AuthorizationRequest(environment, oauth, pending.first, pending.second)
        return when (val result = request.result(callbackUri)) {
            null -> SignInOutcome.Ignored
            is AuthorizationResult.Code -> {
                pendingSignIn.clear()
                session.complete(result.code, request, Build.MODEL)
                SignInOutcome.SignedIn
            }
            AuthorizationResult.Denied -> {
                pendingSignIn.clear()
                SignInOutcome.Failed("Sign-in was cancelled.")
            }
            is AuthorizationResult.Failed -> {
                pendingSignIn.clear()
                SignInOutcome.Failed("Sign-in failed (${result.reason}).")
            }
        }
    }

    private val signOutFailure = MutableStateFlow<String?>(null)
    val signOutError = signOutFailure.asStateFlow()

    /** A push failure must not skip the session revocation; a storage failure must not erase its retry material. */
    suspend fun signOut() {
        try {
            val unregister = authOverrides?.unregisterPush
            if (unregister == null) push.unregisterBeforeSignOut() else unregister()
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (failed: Exception) {
            Log.w("B4MAuth", "Push unregister failed; continuing session sign-out", failed)
        }
        try {
            session.signOut()
            signOutFailure.value = null
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (failed: Exception) {
            Log.w("B4MAuth", "Sign-out data unavailable; local data kept")
            signOutFailure.value = "Sign-out could not finish. Your local data has been kept. Retry when storage is available."
        }
    }

    suspend fun signOutLocally() {
        tokenStore.clear()
        capture.discardAll()
    }

    /** Signs out on this device only, for a session the server has already ended. */
    suspend fun endSessionLocally() {
        signOutLocally()
        session.restore()
    }

    // The server revoked every session when it accepted the request, so there is nothing to call; the signal
    // ignores the 403s of calls still in flight so the restore screen does not flash on the way out.
    private suspend fun endSessionAfterDeletion() {
        deletionSignal.beginSignOutAfterDeletion()
        push.sessionDidEnd()
        endSessionLocally()
    }

    fun close() {
        agentRunMonitor.stopAll()
        agentRunScope.cancel()
        studioScope.cancel()
        authHttp.close()
        http.close()
        storageHttp.close()
        engine.close()
    }
}

sealed interface SignInOutcome {
    data object SignedIn : SignInOutcome
    data object Ignored : SignInOutcome
    data class Failed(val reason: String) : SignInOutcome
}
