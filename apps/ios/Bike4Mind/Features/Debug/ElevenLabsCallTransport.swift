#if DEBUG
  import AVFAudio
  import B4MKit
  import ElevenLabs
  import Foundation
  import os

  /// `RealtimeCallTransport` over the ElevenLabs Swift SDK, which runs the call on LiveKit.
  ///
  /// LiveKit's `AudioManager` owns the audio session during a call: `.playAndRecord` in `.videoChat` mode with the
  /// speaker preferred and Bluetooth allowed, set up when its engine starts and deactivated when it stops. Never
  /// activate `AVVoiceAudioSession` next to it.
  @MainActor
  final class ElevenLabsCallTransport: RealtimeCallTransport {
    private var client: ConversationClient?
    private var tap: CallAudioTap?
    private var microphoneWatch: Task<Void, Never>?

    func connect(
      token: String, options: RealtimeCallOptions, onEvent: @escaping @Sendable (RealtimeCallEvent) -> Void
    ) async throws -> String {
      let tap = CallAudioTap(onEvent: onEvent)
      // One client per call, so no mute or history carries over.
      let client = ConversationClient(callbacks: Self.callbacks(tap: tap, onEvent: onEvent))
      client.addMicAudioObserver(tap.microphone)
      client.addAgentAudioObserver(tap.agent)
      self.client = client
      self.tap = tap

      let result = try await client.startVoiceConversation(
        .conversationToken { token },
        config: ConversationConfig(
          networkConfiguration: WebRTCConfiguration(strategy: options.relayOnly ? .relayOnly : .automatic),
          // Without it the SDK never calls onAgentStateChange.
          agentStateConfiguration: .default))
      microphoneWatch = Task {
        while !Task.isCancelled {
          try? await Task.sleep(for: .milliseconds(500))
          tap.checkMicrophone()
        }
      }
      return Self.describe(result.metrics)
    }

    func setMicrophoneMuted(_ muted: Bool) async throws {
      try await client?.setMicMuted(muted)
    }

    func disconnect() async {
      microphoneWatch?.cancel()
      microphoneWatch = nil
      let ended = client
      client = nil
      tap = nil
      await ended?.endConversation()
    }

    private static func callbacks(
      tap: CallAudioTap, onEvent: @escaping @Sendable (RealtimeCallEvent) -> Void
    ) -> ConversationCallbacks {
      ConversationCallbacks(
        onDisconnect: { reason in
          switch reason {
          case .userEnded: break
          case .agentEnded(let details): onEvent(.disconnected(.agentEnded(detail: describe(details))))
          case .error(let details): onEvent(.disconnected(.dropped(detail: describe(details))))
          }
        },
        onError: { onEvent(.problem($0.localizedDescription)) },
        onAgentResponse: { text, _ in onEvent(.agentResponse(characters: text.count)) },
        onUserTranscript: { text, _ in onEvent(.userTranscript(characters: text.count)) },
        onInterruption: { _ in
          tap.interrupted()
          onEvent(.interrupted)
        },
        onUnhandledClientToolCall: { call in
          onEvent(.toolDeclined(name: call.toolName))
          throw ClientToolError("This tool is not available in this call. Answer without it.")
        },
        onAgentStateChange: { state in
          switch state {
          case .listening: onEvent(.agentActivity(.listening))
          case .thinking: onEvent(.agentActivity(.thinking))
          case .speaking: onEvent(.agentActivity(.speaking))
          }
        }
      )
    }

    private nonisolated static func describe(_ details: EndReason.Details) -> String? {
      let parts = [
        details.roomDisconnectReason?.rawValue, details.closeCode.map(String.init), details.closeReason,
        details.message,
      ].compactMap { $0 }
      return parts.isEmpty ? nil : parts.joined(separator: ", ")
    }

    private static func describe(_ metrics: ConversationStartupMetrics) -> String {
      [
        ("room", metrics.roomConnect), ("agent joined", metrics.agentReady), ("init", metrics.conversationInit),
        ("metadata", metrics.initiationMetadata),
      ].compactMap { name, time in time.map { "\(name) \(Int(($0 * 1000).rounded())) ms" } }
        .joined(separator: ", ")
    }
  }

  /// Feeds both sides of the call into a `TurnDelayMeter`. The SDK calls the observers on its audio threads.
  private final class CallAudioTap: Sendable {
    /// Buffers come every 10 ms, so this long without one means the capture engine is not running.
    private static let microphoneTimeout: TimeInterval = 1

    private struct State {
      var meter = TurnDelayMeter()
      var lastMicrophoneBuffer: TimeInterval?
      var isMicrophoneFlowing = false
    }

    let microphone: LevelObserver
    let agent: LevelObserver
    private let state: OSAllocatedUnfairLock<State>
    private let onEvent: @Sendable (RealtimeCallEvent) -> Void

    init(onEvent: @escaping @Sendable (RealtimeCallEvent) -> Void) {
      let state = OSAllocatedUnfairLock(initialState: State())
      self.state = state
      self.onEvent = onEvent
      microphone = LevelObserver { level, duration, time in
        state.withLock {
          $0.lastMicrophoneBuffer = time
          $0.meter.microphone(level: level, duration: duration, at: time)
        }
      }
      agent = LevelObserver { level, _, time in
        guard let onset = state.withLock({ $0.meter.agent(level: level, at: time) }) else { return }
        onEvent(.agentAudioStarted(delay: onset.delay))
      }
    }

    func interrupted() {
      state.withLock { $0.meter.interrupted() }
    }

    func checkMicrophone() {
      let now = ProcessInfo.processInfo.systemUptime
      let change: Bool? = state.withLock {
        let isFlowing = $0.lastMicrophoneBuffer.map { now - $0 < Self.microphoneTimeout } ?? false
        guard isFlowing != $0.isMicrophoneFlowing else { return nil }
        $0.isMicrophoneFlowing = isFlowing
        return isFlowing
      }
      if let change { onEvent(.microphoneFlowing(change)) }
    }
  }

  private final class LevelObserver: ConversationAudioObserver {
    private let onLevel: @Sendable (_ level: Double, _ duration: TimeInterval, _ time: TimeInterval) -> Void

    init(onLevel: @escaping @Sendable (Double, TimeInterval, TimeInterval) -> Void) {
      self.onLevel = onLevel
    }

    func didReceive(_ buffer: AVAudioPCMBuffer) {
      onLevel(
        AudioLevel.decibels(of: buffer), Double(buffer.frameLength) / buffer.format.sampleRate,
        ProcessInfo.processInfo.systemUptime)
    }
  }
#endif
