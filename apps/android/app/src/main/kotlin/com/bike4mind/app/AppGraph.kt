package com.bike4mind.app

import android.content.Context
import android.graphics.Bitmap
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
import com.bike4mind.app.media.readStorageStream
import com.bike4mind.app.push.AgentRunNotifications
import com.bike4mind.app.push.FcmClient
import com.bike4mind.app.push.SharedPreferencesPushTokenMemory
import com.bike4mind.app.storage.KeystoreTokenStore
import com.bike4mind.app.storage.PreferencesVoiceSelectionStore
import com.bike4mind.app.voice.AndroidSpeechListener
import com.bike4mind.app.voice.AudioFocusSession
import com.bike4mind.app.voice.DeviceSpeechSpeaker
import com.bike4mind.app.voice.MediaClipPlayer
import com.bike4mind.app.widgets.GlanceWidgetUpdater
import com.bike4mind.app.widgets.HomeWidgets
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
import com.bike4mind.kit.agents.AgentRunTrackers
import com.bike4mind.kit.agents.AgentRunWire
import com.bike4mind.kit.approvals.PendingActionWire
import com.bike4mind.kit.artifacts.ArtifactDetailController
import com.bike4mind.kit.artifacts.ArtifactDocuments
import com.bike4mind.kit.artifacts.ArtifactListController
import com.bike4mind.kit.artifacts.ArtifactsRepository
import com.bike4mind.kit.auth.AuthApi
import com.bike4mind.kit.auth.AuthSession
import com.bike4mind.kit.auth.AuthorizationRequest
import com.bike4mind.kit.auth.AuthorizationResult
import com.bike4mind.kit.auth.OAuthConfiguration
import com.bike4mind.kit.briefs.BriefController
import com.bike4mind.kit.briefs.BriefWire
import com.bike4mind.kit.briefs.BusyBlockBriefController
import com.bike4mind.kit.briefs.BusyBlockSyncer
import com.bike4mind.kit.briefs.BusyBlocksWire
import com.bike4mind.kit.capture.CaptureDestination
import com.bike4mind.kit.capture.CaptureEngine
import com.bike4mind.kit.capture.CaptureJobStore
import com.bike4mind.kit.capture.CaptureWire
import com.bike4mind.kit.capture.ComposerAttachments
import com.bike4mind.kit.capture.IncomingFile
import com.bike4mind.kit.capture.TranscriptionWire
import com.bike4mind.kit.capture.TurnSender
import com.bike4mind.kit.capture.VoiceDictation
import com.bike4mind.kit.chat.ChatController
import com.bike4mind.kit.chat.ChatReceipt
import com.bike4mind.kit.chat.ChatSendWire
import com.bike4mind.kit.chat.DefaultChatModel
import com.bike4mind.kit.chat.LiveChatBackend
import com.bike4mind.kit.credits.CreditsController
import com.bike4mind.kit.environment.ServerEnvironment
import com.bike4mind.app.lakes.LakeTempFiles
import com.bike4mind.kit.lakes.LakeDetailController
import com.bike4mind.kit.lakes.LakeDownloads
import com.bike4mind.kit.lakes.LakeListController
import com.bike4mind.kit.lakes.LakesBackend
import com.bike4mind.kit.lakes.LakesWire
import com.bike4mind.kit.media.FileMediaListCache
import com.bike4mind.kit.media.LineageController
import com.bike4mind.kit.media.MediaDetailController
import com.bike4mind.kit.media.MediaExportController
import com.bike4mind.kit.media.MediaExporter
import com.bike4mind.kit.media.MediaFirstPageStore
import com.bike4mind.kit.media.MediaGalleryController
import com.bike4mind.kit.media.MediaItem
import com.bike4mind.kit.media.MediaWire
import com.bike4mind.kit.networking.ApiException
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
import com.bike4mind.kit.voice.ServerSpeechSpeaker
import com.bike4mind.kit.voice.VoiceAccount
import com.bike4mind.kit.voice.VoiceCatalog
import com.bike4mind.kit.voice.VoiceConversation
import com.bike4mind.kit.voice.VoicePhrases
import com.bike4mind.kit.voice.VoicePicker
import com.bike4mind.kit.voice.VoiceWire
import com.bike4mind.kit.widgets.PendingDecisionsWire
import com.bike4mind.kit.widgets.WidgetSnapshotRecorder
import io.ktor.client.HttpClient
import io.ktor.client.engine.okhttp.OkHttp
import io.ktor.client.plugins.websocket.WebSockets
import java.io.ByteArrayOutputStream
import java.io.File
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.job
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/**
 * Every long-lived object, wired once per server. Twin of apps/ios Bike4Mind/AppModel.swift: the screens get
 * what they need from here and never build HTTP clients of their own.
 */
class AppGraph(context: Context, val environment: ServerEnvironment) {
    private val appContext = context.applicationContext
    private val identity = ClientIdentity.android(BuildConfig.VERSION_NAME)
    val upgradeSignal = ClientUpgradeSignal()

    /** Raised by any call while the account waits to be deleted; AppRoot shows the restore screen. */
    val deletionSignal = AccountDeletionSignal()

    private val engine = OkHttp.create()

    // Sign-in calls carry the identity (so the version gate covers them) but never a bearer token: a refresh
    // sent through the authenticated client would answer its own 401 with another refresh.
    private val authHttp = HttpClient(engine) { B4MTransport(identity, upgradeSignal, tokens = null).install(this) }
    private val authApi = AuthApi(environment, authHttp)
    private val tokenStore = KeystoreTokenStore(context)
    val session = AuthSession(authApi, tokenStore)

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
    private val defaultChatModel = DefaultChatModel()
    private val pendingActions = PendingActionWire(environment, http)
    private val chatBackend = LiveChatBackend(
        sessions,
        ::sendChat,
        RealtimeConnection(environment, http),
        pendingActions,
    )

    /** Answers a notification's Approve or Deny (push/NotificationActionReceiver). */
    val notificationAnswers = NotificationAnswerer(pendingActions, briefs)

    // Agent runs outlive the chat that started them, so they are followed from this scope, not a screen's.
    private val agentRunScope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val agentRunApi = AgentRunWire(environment, http)
    private val agentRunNotifications = AgentRunNotifications(appContext)

    /** What the home-screen widgets show (widgets/HomeWidgets.kt), written as the app learns it. */
    val widgets = WidgetSnapshotRecorder(HomeWidgets.store(appContext), GlanceWidgetUpdater(appContext)) { message, failure ->
        Log.w("B4MWidgets", message, failure)
    }
    private val widgetScope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val pendingDecisions = PendingDecisionsWire(environment, http)
    private val agentRunTracker = AgentRunTrackers(agentRunNotifications, widgets)
    private val agentRunMonitor = AgentRunMonitor(agentRunApi, agentRunTracker, agentRunScope)
    private val agentRuns = AgentRunService(agentRunApi, agentRunTracker, agentRunMonitor)

    init {
        widgetScope.launch { widgets.clearRunning() }
    }

    // Presigned storage URLs carry their own signature; a bearer token or the identity headers would break it.
    private val storageHttp = HttpClient(engine)

    /** Gallery tiles and full images, fetched from presigned storage URLs through [storageHttp]. */
    val mediaImages = MediaImageLoader(storageHttp, File(context.cacheDir, "media-thumbnails"), environment)
    private val captureWire = CaptureWire(environment, http, storageHttp)

    /** Uploads a photo for Studio to start a video from. */
    val photos = PhotoUploader(captureWire, media)
    private val transcription = TranscriptionWire(environment, http, storageHttp)
    private val obligations = ObligationsWire(environment, http)
    val lakes: LakesBackend = LakesWire(environment, http)
    val lakeDownloads = LakeDownloads(lakes)

    val lakeTempFiles = LakeTempFiles(appContext.cacheDir)
    private val lakeFilesScope = CoroutineScope(SupervisorJob() + Dispatchers.IO)

    /** Lake file bytes from a presigned URL; through [storageHttp] so the bearer token never goes to storage. */
    suspend fun downloadLakeFile(url: String, target: File) = downloadStorageFile(storageHttp, url, target)

    /** The first [limit] bytes of a lake text file as UTF-8, and whether it was cut; the rest is never downloaded. */
    suspend fun readLakeText(url: String, limit: Int): Pair<String, Boolean> =
        readStorageStream(storageHttp, url) { _, input -> LakeTempFiles.readTextCapped(input, limit) }

    fun discardLakeTempFiles() {
        lakeFilesScope.launch { lakeTempFiles.clear() }
    }

    fun sweepLakeTempLeftovers() {
        lakeFilesScope.launch { lakeTempFiles.sweepLeftovers() }
    }

    fun lakeList(scope: CoroutineScope) = LakeListController(lakes, scope)

    fun lakeDetail(id: String, scope: CoroutineScope) = LakeDetailController(id, lakes, scope)

    /** One "Hand to assistant" run for a scanned bill. */
    fun obligationHandoff() = ObligationHandoffController(captureWire, obligations)

    /** Shares from other apps, run by app/capture/CaptureWorker. One queue per server, like the tokens. */
    val capture = CaptureEngine(
        CaptureJobStore(File(context.filesDir, "capture/" + environment.host)),
    )

    suspend fun enqueueCapture(destination: CaptureDestination, message: String, files: List<IncomingFile>) {
        val login = session.captureLogin() ?: throw ApiException(401)
        capture.enqueue(destination, message, files, login::isCurrent)
    }

    private suspend fun sendChat(message: String, sessionId: String?, fileIds: List<String>): ChatReceipt {
        val login = session.captureLogin() ?: throw ApiException(401)
        return withTurnClient(login) { _, wire -> wire.send(message, sessionId, fileIds) }
    }

    suspend fun runPendingCaptures(): CaptureEngine.RunResult {
        val login = session.captureLogin() ?: return CaptureEngine.RunResult.SETTLED
        return withTurnClient(login) { turnHttp, wire ->
            val api = CaptureWire(environment, turnHttp, storageHttp)
            val sender = TurnSender { message, sessionId, fileIds, beforeSessionRequest, onTurnRequest ->
                wire.send(message, sessionId, fileIds, beforeSessionRequest, onTurnRequest)
            }
            capture.runPending(api, sender, login::isCurrent)
        }
    }

    private suspend fun <T> withTurnClient(
        login: AuthSession.CapturedLogin,
        block: suspend (HttpClient, ChatSendWire) -> T,
    ): T {
        val turnHttp = HttpClient(engine) { B4MTransport(identity, upgradeSignal, login, deletionSignal).install(this) }
        try {
            return block(turnHttp, ChatSendWire(environment, turnHttp, defaultChatModel, login.identity))
        } finally {
            turnHttp.close()
        }
    }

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

    private val voiceScope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private val voiceWire = VoiceWire(environment, http)

    /** The premium voice catalog and this device's pick, shared by the voice screen and Settings. */
    val voiceCatalog = VoiceCatalog(
        wire = voiceWire,
        voiceSessionsEnabled = { clientConfig().features.voiceSessions },
        store = PreferencesVoiceSelectionStore(appContext),
        scope = voiceScope,
        currentAccount = {
            session.accessToken()?.let(AccountProfile::userId)?.let { VoiceAccount.of(it, environment.baseUrl) }
        },
    )

    fun voicePicker() = VoicePicker(voiceCatalog, MediaClipPlayer(appContext.cacheDir))

    /**
     * A hands-free conversation in [sessionId] (null starts a new chat). Replies use the picked premium voice when
     * it answers in time, else [device]; every call must come from the main thread.
     */
    suspend fun voiceConversation(
        sessionId: String?,
        device: DeviceSpeechSpeaker,
        phrases: VoicePhrases,
        scope: CoroutineScope,
        onSessionStarted: (String) -> Unit,
    ): VoiceConversation {
        val speaker = voiceCatalog.premiumVoice()?.let { voiceId ->
            ServerSpeechSpeaker(voiceWire, voiceId, device, MediaClipPlayer(appContext.cacheDir), scope)
        } ?: device
        return VoiceConversation(
            sessionId = sessionId,
            backend = chatBackend,
            listener = AndroidSpeechListener(appContext),
            speaker = speaker,
            audioSession = AudioFocusSession(appContext),
            phrases = phrases,
            scope = scope,
            onSessionStarted = onSessionStarted,
        )
    }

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
        capture.discardAll { !session.isSignedIn.value }
        mediaFirstPages.invalidate()
        studioModels.invalidate()
        defaultChatModel.invalidate()
        voiceCatalog.reset()
        generationReset.await()
        mediaImages.clear()
        lakeDownloads.clear()
        withContext(Dispatchers.IO) {
            mediaExports.deleteRecursively()
            lakeTempFiles.clear()
            // A poll or fetch still in flight would write the last account's data back after the reset.
            agentRunMonitor.stopAll()
            widgetScope.coroutineContext.job.children.forEach { it.cancelAndJoin() }
            widgets.signOut()
        }
    }

    /** Re-reads the balance and the decisions waiting for the widgets; on every foreground while signed in. */
    fun refreshWidgets() {
        widgetScope.launch {
            if (session.accessToken() == null) return@launch
            widgetRead("credits") { widgets.recordCredits(accountApi.getCreditBalance().requireBody().balance.toDouble()) }
            widgetRead("pending decisions") { widgets.recordPendingDecisions(pendingDecisions.count()) }
        }
    }

    /** The gallery's newest image, for the latest-creation widget; its tile thumbnail is reused. */
    fun publishLatestImage(item: MediaItem) {
        widgetScope.launch {
            if (widgets.hasLatestGeneration(item.id)) return@launch
            val jpeg = mediaImages.thumbnail(item)?.let { bitmap ->
                ByteArrayOutputStream().also { bitmap.compress(Bitmap.CompressFormat.JPEG, WIDGET_JPEG_QUALITY, it) }.toByteArray()
            }
            widgets.recordLatestGeneration(item.id, item.displayTitle ?: item.fileName, item.createdAt.toEpochMilli(), jpeg)
        }
    }

    private suspend fun widgetRead(what: String, read: suspend () -> Unit) {
        try {
            read()
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (failed: Exception) {
            // The widget keeps its last value; approvals in it still lapse on the widget's own clock.
            Log.w("B4MWidgets", "Refreshing the widget $what failed", failed)
        }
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
                // Capture state predates account ids on jobs. Keep it only when the server confirms the same account.
                session.complete(result.code, request, Build.MODEL) {
                    check(capture.discardAll()) { "Could not clear the previous Capture queue" }
                }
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

    /** Unregisters push, then ends the session on the server; the local sign-out happens even when offline. */
    suspend fun signOut() {
        try {
            push.unregisterBeforeSignOut()
            session.signOut()
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (offline: Exception) {
            endSessionLocally()
        }
    }

    suspend fun signOutLocally() {
        session.clearLogin()
        capture.discardAll { !session.isSignedIn.value }
    }

    /** Signs out on this device only, for a session the server has already ended. */
    suspend fun endSessionLocally() {
        signOutLocally()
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
        voiceScope.cancel()
        widgetScope.cancel()
        authHttp.close()
        http.close()
        storageHttp.close()
        engine.close()
    }
}

private const val WIDGET_JPEG_QUALITY = 85

sealed interface SignInOutcome {
    data object SignedIn : SignInOutcome
    data object Ignored : SignInOutcome
    data class Failed(val reason: String) : SignInOutcome
}
