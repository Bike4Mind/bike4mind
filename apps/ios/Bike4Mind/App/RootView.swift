import B4MKit
import EventKit
import SwiftUI

/// Routes between sign-in, the locked screen and the signed-in shell purely from `AuthController.state`;
/// the update-required screen (`ClientUpgradeStatus`) covers all of them.
struct RootView: View {
  @Environment(AuthController.self) private var auth
  @Environment(AppServices.self) private var services
  @Environment(\.scenePhase) private var scenePhase
  @AppStorage(Onboarding.completedKey) private var isOnboardingCompleted = false
  @State private var lifecycle = AuthLifecycle()
  /// Whether the signed-in shell has been built this session; App Lock then covers it instead of replacing it.
  @State private var showsRecoveryConsent = false
  @State private var recoveryConsentID: UUID?
  @State private var isRecoveringSession = false
  @State private var recoveryFailed = false
  @State private var hasShownShell = false

  var body: some View {
    let upgrade = services.clientUpgrade
    // Same covering as App Lock: what sits underneath stays mounted (signed in, drafts intact, and still
    // seeing foregrounds that re-check) but cannot be seen, tapped or reached by VoiceOver.
    ZStack {
      authRoutedContent
        .redacted(reason: upgrade.isUpgradeRequired ? .placeholder : [])
        .blur(radius: upgrade.isUpgradeRequired ? 24 : 0)
        .allowsHitTesting(!upgrade.isUpgradeRequired)
        .accessibilityHidden(upgrade.isUpgradeRequired)
      if let notice = upgrade.notice {
        UpdateRequiredView(
          minimumVersion: notice.minimumVersion, isChecking: upgrade.isChecking,
          tryAgain: { Task { await upgrade.recheck() } }
        )
        .transition(.opacity)
      }
    }
    .animation(.default, value: upgrade.notice)
    .onChange(of: upgrade.isUpgradeRequired) { _, isRequired in
      // The socket parks while the build is refused; bring it back as soon as the server lets it through.
      guard !isRequired, auth.state == .signedIn else { return }
      let realtime = services.realtime
      Task { await realtime.resume() }
    }
  }

  private var authRoutedContent: some View {
    Group {
      switch auth.state {
      case .restoring:
        if let issue = auth.restoreIssue {
          VStack(spacing: 16) {
            Text("Sign-in could not be restored")
              .font(.headline)
            Text(
              issue == .differentServer
                ? "The stored sign-in belongs to another server. Your saved data has been kept."
                : "Stored sign-in data could not be read safely. Your saved data has been kept."
            )
            .multilineTextAlignment(.center)
            Text("Unlock the device and try again. If this continues, contact support before removing app data.")
              .multilineTextAlignment(.center)
              .foregroundStyle(.secondary)
            Button("Try again") { auth.restore() }
              .disabled(isRecoveringSession)
            if auth.canRecoverStoredSession {
              Button("Preserve stored data and sign in again") {
                do {
                  recoveryConsentID = try auth.prepareStoredSessionRecovery()
                  showsRecoveryConsent = true
                } catch {
                  recoveryConsentID = nil
                  recoveryFailed = true
                }
              }
              .disabled(isRecoveringSession)
              .confirmationDialog("Preserve the previous sign-in?", isPresented: $showsRecoveryConsent) {
                Button("Preserve and continue") {
                  guard let consentID = recoveryConsentID else {
                    recoveryFailed = true
                    return
                  }
                  recoveryConsentID = nil
                  isRecoveringSession = true
                  recoveryFailed = false
                  Task {
                    defer { isRecoveringSession = false }
                    do { try await auth.recoverStoredSession(consentID: consentID) } catch { recoveryFailed = true }
                  }
                }
              } message: {
                Text(
                  "The previous sign-in and saved captures will stay protected on this device. They will not be sent or assigned to your next account. Server sign-out is not confirmed."
                )
              }
            }
            if auth.storedSessionRecoveryStatus == .unsupported {
              Text("Recovery is not supported on this device. Your saved data is kept. Contact support for help.")
                .foregroundStyle(.secondary)
            } else if auth.storedSessionRecoveryStatus == .unavailable {
              Text("Recovery could not be prepared. Unlock the device and try again. Your saved data is kept.")
                .foregroundStyle(.secondary)
            }
            if recoveryFailed {
              Text("Recovery could not finish. Your previous data is kept. Try again.")
                .foregroundStyle(.secondary)
            }
          }
          .padding()
          .accessibilityIdentifier("session-restore-issue")
        } else {
          ProgressView()
            .task { auth.restore() }
        }
      case .signedOut(let reason):
        if Onboarding.shouldShow(isCompleted: isOnboardingCompleted, signOutReason: reason) {
          OnboardingView { isOnboardingCompleted = true }
        } else {
          SignInView(signOutReason: reason)
        }
      case .signedIn, .locked:
        signedInContent
      }
    }
    .animation(.default, value: auth.state)
    .onChange(of: auth.state) { _, state in
      handleAuthState(state)
    }
    .onChange(of: scenePhase, initial: true) { _, phase in
      // Lock on the way out so the app-switcher snapshot never shows content.
      if phase == .background {
        if auth.state == .signedIn || auth.state == .locked {
          services.busyBlockRefresh.scheduleNext(after: services.busyBlockSyncer.lastOutcome)
        }
        auth.lockIfNeeded()
      }
      guard phase == .active else { return }
      appDidBecomeActive()
    }
    .onReceive(NotificationCenter.default.publisher(for: .EKEventStoreChanged)) { _ in
      guard auth.state == .signedIn else { return }
      let syncer = services.busyBlockSyncer
      syncer.scheduleSync(force: true)
    }
  }

  /// The shell stays mounted under the lock so drafts, optimistic turns and open sheets survive backgrounding.
  /// A cold launch straight into `.locked` shows only the lock until the first unlock builds the shell.
  @ViewBuilder
  private var signedInContent: some View {
    let isLocked = auth.state == .locked
    ZStack {
      if hasShownShell || !isLocked {
        signedInShell
          .redacted(reason: isLocked ? .placeholder : [])
          .blur(radius: isLocked ? 24 : 0)
          .allowsHitTesting(!isLocked)
          .accessibilityHidden(isLocked)
          .onAppear { hasShownShell = true }
      }
      if isLocked {
        LockedView()
          .transition(.opacity)
      }
    }
  }

  @ViewBuilder
  private var signedInShell: some View {
    switch services.accountStatus.state {
    case .active:
      AppShellView()
        .task { await services.realtime.start() }
    case .deletionPending(let scheduledFor):
      AccountRestoreView(scheduledFor: scheduledFor)
    }
  }

  /// Idempotent foreground refresh; also run once from the launch edge, because a cold launch reaches
  /// `.active` while auth is still restoring.
  private func appDidBecomeActive() {
    let upgrade = services.clientUpgrade
    Task { await upgrade.recheck() }
    Task { await services.push.appDidBecomeActive() }
    Task { await auth.retryPendingRevocations() }
    services.resumeCapture()
    // A socket that gave up reconnecting while backgrounded gets a fresh start.
    if auth.state == .signedIn {
      let realtime = services.realtime
      Task { await realtime.resume() }
      services.refreshWidgetCredits()
      services.refreshWidgetPendingDecisions()
      let syncer = services.busyBlockSyncer
      syncer.scheduleSync()
    }
  }

  private func handleAuthState(_ state: AuthController.State) {
    let plan = lifecycle.transition(to: state)
    if state == .signedIn || state == .locked {
      // Someone who got this far never needs the welcome, e.g. a session restored after a reinstall.
      isOnboardingCompleted = true
    }
    if plan.startsSession {
      // First sign-in (or a restored launch) is the moment to ask for quiet push authorization.
      Task { await services.push.sessionDidStart() }
      services.questActivities.sessionDidStart()
      services.busyBlockSyncer.sessionDidStart()
    }
    if plan.releasesPendingRoute {
      services.navigator.releasePendingRoute()
    }
    if plan.runsLaunchWork {
      services.prepareWidgets()
      appDidBecomeActive()
    }
    if plan.endsSession {
      endSession()
    }
  }

  private func endSession() {
    hasShownShell = false
    services.accountStatus.reset()
    services.busyBlockRefresh.cancelPending()
    services.credits.invalidate()
    // The profile belongs to the account that fetched it; the next sign-in must not see it.
    services.accountProfiles.invalidate()
    services.transcriptCache.invalidate()
    // The model lists depend on the account's plan, so they go with it.
    services.studioModels.invalidate()
    // Decoded images are account content too, and this runs for server-forced sign-outs as well as user-initiated ones.
    ThumbnailCache.shared.removeAll()
    ThumbnailCache.fullSize.removeAll()
    // Cached rows belong to the account that fetched them.
    let realtime = services.realtime
    Task { await realtime.stop() }
    services.sessionsModel.reset()
    Task { await services.sessionListCache.clear() }
    let mediaFirstPages = services.mediaFirstPages
    Task { await mediaFirstPages.invalidate() }
    services.discardAccountContent()
    services.push.sessionDidEnd()
    services.voiceCatalog.reset()
    // A session that ended on its own cannot unregister tokens; the activities still must not linger.
    services.questActivities.sessionDidEnd()
    let monitor = services.agentRunMonitor
    Task { await monitor.stopAll() }
    // The widgets sit on the Home Screen: they must not keep showing the last account's data.
    let widgets = services.widgets
    Task { await widgets.signOut() }
    services.navigator.reset()
  }
}
