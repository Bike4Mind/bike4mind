#if DEBUG
  import AVFAudio
  import Foundation
  import Network

  /// Reports what happens around a call for the event log: audio route, interruptions and network path. It only
  /// observes; the call's SDK owns the audio session.
  @MainActor
  @Observable
  final class CallEnvironmentMonitor {
    private(set) var route = CallEnvironmentMonitor.currentRoute()

    @ObservationIgnored private var observers: [any NSObjectProtocol] = []
    @ObservationIgnored private var pathMonitor: NWPathMonitor?

    func start(onEvent: @escaping @MainActor (String) -> Void) {
      stop()
      observe(AVAudioSession.routeChangeNotification) { [weak self] info in
        let reason = info[AVAudioSessionRouteChangeReasonKey].flatMap(
          AVAudioSession.RouteChangeReason.init(rawValue:))
        let route = Self.currentRoute()
        self?.route = route
        onEvent("audio route: \(route) (\(Self.describe(reason)), \(Self.outputLatency()))")
      }
      observe(AVAudioSession.interruptionNotification) { info in
        let type = info[AVAudioSessionInterruptionTypeKey].flatMap(
          AVAudioSession.InterruptionType.init(rawValue:))
        guard type == .ended else { return onEvent("audio interruption began") }
        let options = AVAudioSession.InterruptionOptions(rawValue: info[AVAudioSessionInterruptionOptionKey] ?? 0)
        onEvent("audio interruption ended (should resume: \(options.contains(.shouldResume)))")
      }
      observe(AVAudioSession.mediaServicesWereResetNotification) { _ in onEvent("media services were reset") }

      let monitor = NWPathMonitor()
      monitor.pathUpdateHandler = { path in
        let interfaces = path.availableInterfaces.filter { path.usesInterfaceType($0.type) }.map { "\($0.type)" }
        let summary = path.status == .satisfied ? interfaces.joined(separator: ", ") : "offline"
        Task { @MainActor in onEvent("network: \(summary)") }
      }
      monitor.start(queue: .main)
      pathMonitor = monitor
    }

    func stop() {
      observers.forEach(NotificationCenter.default.removeObserver)
      observers = []
      pathMonitor?.cancel()
      pathMonitor = nil
    }

    private func observe(_ name: Notification.Name, handler: @escaping @MainActor ([String: UInt]) -> Void) {
      observers.append(
        NotificationCenter.default.addObserver(forName: name, object: nil, queue: .main) { note in
          let info = (note.userInfo ?? [:]).reduce(into: [String: UInt]()) { result, entry in
            if let key = entry.key as? String, let value = entry.value as? UInt { result[key] = value }
          }
          MainActor.assumeIsolated { handler(info) }
        })
    }

    /// Port types only: port names carry the owner's name ("Sam's AirPods") and the log gets shared.
    static func currentRoute() -> String {
      let route = AVAudioSession.sharedInstance().currentRoute
      let outputs = route.outputs.map(\.portType.rawValue).joined(separator: "+")
      let inputs = route.inputs.map(\.portType.rawValue).joined(separator: "+")
      return "\(outputs.isEmpty ? "none" : outputs) / mic \(inputs.isEmpty ? "none" : inputs)"
    }

    static func outputLatency() -> String {
      "output latency \(Int((AVAudioSession.sharedInstance().outputLatency * 1000).rounded())) ms"
    }

    private static func describe(_ reason: AVAudioSession.RouteChangeReason?) -> String {
      switch reason {
      case .newDeviceAvailable: "device connected"
      case .oldDeviceUnavailable: "device gone"
      case .categoryChange: "category change"
      case .override: "override"
      case .wakeFromSleep: "wake from sleep"
      case .noSuitableRouteForCategory: "no suitable route"
      case .routeConfigurationChange: "configuration change"
      case .unknown, nil: "unknown reason"
      @unknown default: "other reason"
      }
    }
  }
#endif
