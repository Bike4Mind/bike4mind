import Foundation
import Observation

/// Runs one realtime voice call at a time: opens it on the server, connects the transport, keeps it billed while it is
/// up, and always settles it. The server counts an unended call against the caller for many minutes, so anything that
/// might be open is recorded before it is opened and settled by the next screen if this one never gets to.
@MainActor
@Observable
public final class RealtimeCallModel {
  public enum Phase: String, Sendable {
    case idle, starting, connecting, connected, ending
  }

  public enum EndReason: Equatable, Sendable {
    case hungUp
    case timeLimit
    case agentEnded(detail: String?)
    case dropped(detail: String?)
    case failedToStart(String)
    case failedToConnect(String)

    public var summary: String {
      switch self {
      case .hungUp: "You ended the call"
      case .timeLimit: "Time limit reached"
      case .agentEnded(let detail): Self.join("Agent ended the call", detail)
      case .dropped(let detail): Self.join("Call dropped", detail)
      case .failedToStart(let detail): Self.join("Could not start", detail)
      case .failedToConnect(let detail): Self.join("Could not connect", detail)
      }
    }

    private static func join(_ text: String, _ detail: String?) -> String {
      detail.map { "\(text): \($0)" } ?? text
    }
  }

  public struct LogEntry: Identifiable, Equatable, Sendable {
    public let id: Int
    public let date: Date
    public let text: String
  }

  /// Must stay in sync with MAX_SESSION_SECONDS in packages/server-utils/src/voice/voiceSessionLimits.ts: the credit
  /// hold covers a call this long and no longer.
  public static let maximumDuration: Duration = .seconds(300)
  public static let activityInterval: Duration = .seconds(30)

  public private(set) var phase = Phase.idle
  public private(set) var isMuted = false
  public private(set) var agentActivity: RealtimeAgentActivity?
  public private(set) var endReason: EndReason?
  /// From the start press until the agent was ready, including the server's part.
  public private(set) var connectTime: TimeInterval?
  public private(set) var connectedAt: Date?
  public private(set) var turnDelays: [TimeInterval] = []
  public private(set) var log: [LogEntry] = []

  private let api: any RealtimeCallAPI
  private let transport: any RealtimeCallTransport
  private let store: any RealtimeCallStore
  private let now: @Sendable () -> Date
  private let sleep: @Sendable (Duration) async throws -> Void

  /// Bumped by every start and every end; work from an older call stops when it sees a newer value.
  private var generation = 0
  private var provisioning: Task<RealtimeCallGrant, any Error>?
  private var connecting: Task<String, any Error>?
  private var callTasks: [Task<Void, Never>] = []
  private var ending: Task<Void, Never>?

  public init(
    api: any RealtimeCallAPI, transport: any RealtimeCallTransport, store: any RealtimeCallStore,
    now: @escaping @Sendable () -> Date = { Date() },
    sleep: @escaping @Sendable (Duration) async throws -> Void = { try await Task.sleep(for: $0) }
  ) {
    self.api = api
    self.transport = transport
    self.store = store
    self.now = now
    self.sleep = sleep
  }

  public var medianTurnDelay: TimeInterval? {
    guard !turnDelays.isEmpty else { return nil }
    let sorted = turnDelays.sorted()
    let middle = sorted.count / 2
    return sorted.count.isMultiple(of: 2) ? (sorted[middle - 1] + sorted[middle]) / 2 : sorted[middle]
  }

  public var logText: String {
    let style = Date.ISO8601FormatStyle(includingFractionalSeconds: true)
    return log.map { "\($0.date.formatted(style)) \($0.text)" }.joined(separator: "\n")
  }

  public func note(_ text: String) {
    log.append(LogEntry(id: log.count, date: now(), text: text))
  }

  // MARK: - Call

  public func start(options: RealtimeCallOptions = RealtimeCallOptions()) async {
    guard phase == .idle else { return }
    generation += 1
    let mine = generation
    phase = .starting
    isMuted = false
    agentActivity = nil
    endReason = nil
    connectTime = nil
    connectedAt = nil
    turnDelays = []
    let pressed = now()
    note("start pressed (relay only: \(options.relayOnly))")

    if store.load().mayBeOpen {
      let isSettled = await settle()
      guard mine == generation else { return }
      guard isSettled else {
        return await finish(.failedToStart("the previous call could not be ended yet; try again"))
      }
    }

    let grant: RealtimeCallGrant
    do {
      let provisioning = Task { try await provision() }
      self.provisioning = provisioning
      grant = try await provisioning.value
    } catch {
      guard mine == generation else { return }
      return await finish(.failedToStart(Self.describe(error)))
    }
    guard mine == generation else { return }
    note("server opened the call in \(Self.milliseconds(now().timeIntervalSince(pressed)))")

    phase = .connecting
    let (events, continuation) = AsyncStream<RealtimeCallEvent>.makeStream()
    callTasks.append(
      Task { [weak self] in
        for await event in events {
          guard let self, mine == self.generation else { return }
          self.handle(event)
        }
      })
    do {
      let connecting = Task {
        try await transport.connect(token: grant.conversationToken, options: options) { continuation.yield($0) }
      }
      self.connecting = connecting
      let timings = try await connecting.value
      guard mine == generation else { return }
      let connected = now()
      connectedAt = connected
      connectTime = connected.timeIntervalSince(pressed)
      phase = .connected
      note("connected in \(Self.milliseconds(connected.timeIntervalSince(pressed))) (\(timings))")
      keepAlive(sessionID: grant.sessionID)
    } catch {
      guard mine == generation else { return }
      await finish(.failedToConnect(Self.describe(error)))
    }
  }

  public func setMuted(_ muted: Bool) async {
    guard phase == .connected, muted != isMuted else { return }
    let mine = generation
    do {
      try await transport.setMicrophoneMuted(muted)
      guard mine == generation else { return }
      isMuted = muted
      note(muted ? "microphone muted" : "microphone unmuted")
    } catch {
      note("could not change mute: \(Self.describe(error))")
    }
  }

  /// Hangs up. Returns once the server has been told, so a start after it cannot be settled by this call's end.
  public func end() async {
    await finish(.hungUp)
  }

  /// Ends a call that an earlier run of the app left open.
  public func endLeftoverCall() async {
    guard phase == .idle, store.load().mayBeOpen else { return }
    phase = .ending
    note("ending a call left open earlier")
    // Its own task: the screen that asked may go away before the server answers.
    await Task {
      _ = await settle()
      phase = .idle
    }.value
  }

  // MARK: - Ending

  private func finish(_ reason: EndReason) async {
    if let ending { return await ending.value }
    guard phase != .idle, phase != .ending else { return }
    generation += 1
    phase = .ending
    endReason = reason
    agentActivity = nil
    let lasted = connectedAt.map { " after \(Self.seconds(now().timeIntervalSince($0)))" } ?? ""
    note("ending\(lasted): \(reason.summary)")
    callTasks.forEach { $0.cancel() }
    callTasks = []
    let (provisioning, connecting) = (provisioning, connecting)
    self.provisioning = nil
    self.connecting = nil

    // Its own task, because the caller may be one of the tasks just cancelled, or a screen going away.
    let ending = Task {
      async let disconnected: Void = transport.disconnect()
      // A start request still out may open a call that nothing has recorded yet.
      _ = await provisioning?.result
      if store.load().mayBeOpen { _ = await settle() }
      await disconnected
      _ = await connecting?.result
      phase = .idle
      self.ending = nil
    }
    self.ending = ending
    await ending.value
  }

  /// `true` when nothing is left open on the server.
  private func settle() async -> Bool {
    guard let sessionID = store.load().sessionID else {
      store.save(RealtimeCallRecord())
      return true
    }
    do {
      try await api.end(sessionID: sessionID)
      store.save(RealtimeCallRecord(sessionID: sessionID))
      note("server ended the call")
      return true
    } catch RealtimeCallAPIError.rejected(status: 404, _) {
      store.save(RealtimeCallRecord())
      note("the call's notebook is gone, so there is nothing to end")
      return true
    } catch {
      note("server could not end the call, will try again: \(Self.describe(error))")
      return false
    }
  }

  // MARK: - Starting

  private func provision() async throws -> RealtimeCallGrant {
    let sessionID = store.load().sessionID
    do {
      return try await open(sessionID: sessionID)
    } catch RealtimeCallAPIError.rejected(status: 404, _) where sessionID != nil {
      note("the test notebook is gone, starting a new one")
      store.save(RealtimeCallRecord())
      return try await open(sessionID: nil)
    }
  }

  private func open(sessionID: String?) async throws -> RealtimeCallGrant {
    if let sessionID { store.save(RealtimeCallRecord(sessionID: sessionID, mayBeOpen: true)) }
    do {
      let grant = try await api.start(sessionID: sessionID)
      store.save(RealtimeCallRecord(sessionID: grant.sessionID, mayBeOpen: true))
      return grant
    } catch RealtimeCallAPIError.rejected(let status, let message) where (400..<500).contains(status) {
      // Refused, so nothing was opened. Ending here could end a call another device has on this notebook.
      store.save(RealtimeCallRecord(sessionID: sessionID))
      throw RealtimeCallAPIError.rejected(status: status, message: message)
    }
  }

  // MARK: - While connected

  private func keepAlive(sessionID: String) {
    callTasks.append(
      Task { [weak self, api, sleep] in
        while !Task.isCancelled {
          do {
            try await api.reportActivity(sessionID: sessionID)
            if !Task.isCancelled { self?.note("activity reported") }
          } catch {
            if !Task.isCancelled { self?.note("activity report failed: \(Self.describe(error))") }
          }
          do { try await sleep(Self.activityInterval) } catch { return }
        }
      })
    callTasks.append(
      Task { [weak self, sleep] in
        do { try await sleep(Self.maximumDuration) } catch { return }
        await self?.finish(.timeLimit)
      })
  }

  private func handle(_ event: RealtimeCallEvent) {
    switch event {
    case .agentActivity(let activity):
      agentActivity = activity
      note("agent \(activity.rawValue)")
    case .interrupted:
      note("agent interrupted")
    case .agentAudioStarted(let delay?):
      turnDelays.append(delay)
      note("turn \(turnDelays.count): agent audio \(Self.milliseconds(delay)) after you stopped")
    case .agentAudioStarted(nil):
      note("agent audio started, no turn measured")
    case .userTranscript(let characters):
      note("your turn transcribed (\(characters) characters)")
    case .agentResponse(let characters):
      note("agent reply text (\(characters) characters)")
    case .toolDeclined(let name):
      note("agent asked for tool \(name), declined")
    case .microphoneFlowing(let isFlowing):
      note(isFlowing ? "microphone audio arriving" : "microphone audio stopped")
    case .problem(let detail):
      note("problem: \(detail)")
    case .disconnected(.agentEnded(let detail)):
      Task { await finish(.agentEnded(detail: detail)) }
    case .disconnected(.dropped(let detail)):
      Task { await finish(.dropped(detail: detail)) }
    }
  }

  // MARK: - Text

  private static func describe(_ error: any Error) -> String {
    switch error {
    case RealtimeCallAPIError.rejected(let status, let message): "\(message ?? "refused") (HTTP \(status))"
    case RealtimeCallAPIError.offline: "no connection to the server"
    case RealtimeCallAPIError.signedOut: "signed out"
    case RealtimeCallAPIError.malformedResponse: "unexpected server response"
    default: error.localizedDescription
    }
  }

  static func milliseconds(_ interval: TimeInterval) -> String { "\(Int((interval * 1000).rounded())) ms" }
  private static func seconds(_ interval: TimeInterval) -> String { "\(Int(interval.rounded())) s" }
}
