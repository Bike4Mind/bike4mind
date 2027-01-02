#if DEBUG
  import AVFAudio
  import AVKit
  import B4MKit
  import SwiftUI

  /// DEBUG-only screen that makes a realtime voice call, to learn how the native SDK behaves on a real iPhone.
  /// See DEVICE_TESTING.md for the checklist. Nothing in the app may offer this screen to users.
  struct RealtimeVoiceTestView: View {
    @Environment(AuthController.self) private var auth
    @State private var model: RealtimeCallModel?
    @State private var isSignedOut = false

    var body: some View {
      Group {
        if let model {
          RealtimeVoiceTestForm(model: model)
        } else if isSignedOut {
          ContentUnavailableView("Sign in to test a call", systemImage: "person.slash")
        } else {
          ProgressView()
        }
      }
      .navigationTitle("Realtime voice test")
      .navigationBarTitleDisplayMode(.inline)
      .task(makeModel)
    }

    @Sendable private func makeModel() async {
      guard model == nil else { return }
      let baseURL = auth.environment.baseURL
      let userID = FixtureServices.isEnabled ? "fixture" : await auth.userID()
      guard let userID else {
        isSignedOut = true
        return
      }
      model = RealtimeCallModel(
        api: RealtimeCallClient(baseURL: baseURL, tokens: auth),
        transport: ElevenLabsCallTransport(),
        store: UserDefaultsRealtimeCallStore(account: VoiceAccount(userID: userID, baseURL: baseURL)))
    }
  }

  private struct RealtimeVoiceTestForm: View {
    let model: RealtimeCallModel

    @Environment(\.scenePhase) private var scenePhase
    @State private var environment = CallEnvironmentMonitor()
    @State private var relayOnly = false

    var body: some View {
      Form {
        callSection
        delaySection
        audioSection
        logSection
      }
      .task {
        environment.start { model.note($0) }
        noteDevice()
        await model.endLeftoverCall()
      }
      .onDisappear {
        environment.stop()
        UIApplication.shared.isIdleTimerDisabled = false
        Task { await model.end() }
      }
      .onChange(of: scenePhase) { _, phase in model.note("app \(phase)") }
      .onChange(of: model.phase) { _, phase in
        // Auto-lock mid-call would mix the locked-screen case into every other test.
        UIApplication.shared.isIdleTimerDisabled = phase != .idle
      }
    }

    private var callSection: some View {
      Section {
        LabeledContent("State", value: stateText)
          .accessibilityIdentifier("realtime-test-state")
        if let connectedAt = model.connectedAt, model.phase == .connected {
          LabeledContent("Call time") { Text(connectedAt, style: .timer).monospacedDigit() }
        }
        LabeledContent("Connect time", value: model.connectTime.map(Self.milliseconds) ?? "-")
        LabeledContent("Ended because", value: model.endReason?.summary ?? "-")
          .accessibilityIdentifier("realtime-test-end-reason")

        if model.phase == .idle {
          Button("Start call") { Task { await model.start(options: RealtimeCallOptions(relayOnly: relayOnly)) } }
            .accessibilityIdentifier("realtime-test-start-btn")
        } else {
          Button(model.isMuted ? "Unmute" : "Mute") { Task { await model.setMuted(!model.isMuted) } }
            .disabled(model.phase != .connected)
            .accessibilityIdentifier("realtime-test-mute-btn")
          Button("End call", role: .destructive) { Task { await model.end() } }
            .disabled(model.phase == .ending)
            .accessibilityIdentifier("realtime-test-end-btn")
        }
        Toggle("Relay only", isOn: $relayOnly)
          .disabled(model.phase != .idle)
          .accessibilityIdentifier("realtime-test-relay-toggle")
      } header: {
        Text("Call")
      } footer: {
        Text("Uses credits. Ends at 5 minutes. Relay only skips direct network paths, for comparison.")
      }
    }

    private var delaySection: some View {
      Section {
        LabeledContent("Median", value: model.medianTurnDelay.map(Self.milliseconds) ?? "-")
          .accessibilityIdentifier("realtime-test-median")
        ForEach(Array(model.turnDelays.enumerated()), id: \.offset) { index, delay in
          LabeledContent("Turn \(index + 1)", value: Self.milliseconds(delay))
        }
      } header: {
        Text("Delay after you stop talking")
      } footer: {
        Text(
          """
          From your last loud microphone audio to the agent's first audible audio, both read inside the app. Speech is \
          judged by loudness, so expect an error of some tens of ms, more in a noisy room. Speaker or Bluetooth output \
          latency comes on top and is not included; the log shows what iOS reports for it. Greetings and replies over \
          10 s after you are left out.
          """)
      }
    }

    private var audioSection: some View {
      Section("Audio") {
        LabeledContent("Route", value: environment.route)
          .accessibilityIdentifier("realtime-test-route")
        LabeledContent("Switch output") {
          RoutePicker().frame(width: 44, height: 44)
        }
      }
    }

    private var logSection: some View {
      Section {
        Button("Copy log") { UIPasteboard.general.string = model.logText }
          .accessibilityIdentifier("realtime-test-copy-log-btn")
        ForEach(model.log.reversed()) { entry in
          VStack(alignment: .leading, spacing: Tokens.Spacing.xs) {
            Text(entry.date, format: .dateTime.hour().minute().second().secondFraction(.fractional(3)))
              .foregroundStyle(Tokens.Palette.secondaryText)
            Text(entry.text)
          }
          .font(.caption.monospaced())
        }
      } header: {
        Text("Event log, newest first")
      } footer: {
        Text("Holds timings and lengths, never what was said.")
      }
    }

    private var stateText: String {
      guard model.phase == .connected else { return model.phase.rawValue }
      let activity = model.agentActivity.map { ", agent \($0.rawValue)" } ?? ""
      return "connected\(activity)\(model.isMuted ? ", muted" : "")"
    }

    private func noteDevice() {
      let device = UIDevice.current
      model.note("app \(AppInfo.versionDescription), \(device.systemName) \(device.systemVersion)")
      model.note("microphone permission: \(Self.microphonePermission)")
      model.note("audio route: \(environment.route)")
    }

    private static var microphonePermission: String {
      switch AVAudioApplication.shared.recordPermission {
      case .granted: "granted"
      case .denied: "denied"
      case .undetermined: "not asked yet"
      @unknown default: "unknown"
      }
    }

    private static func milliseconds(_ interval: TimeInterval) -> String {
      "\(Int((interval * 1000).rounded())) ms"
    }
  }

  private struct RoutePicker: UIViewRepresentable {
    func makeUIView(context: Context) -> AVRoutePickerView { AVRoutePickerView() }
    func updateUIView(_ view: AVRoutePickerView, context: Context) {}
  }
#endif
