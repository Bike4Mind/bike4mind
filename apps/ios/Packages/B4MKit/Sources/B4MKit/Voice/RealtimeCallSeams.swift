import Foundation

public struct RealtimeCallOptions: Equatable, Sendable {
  /// Sends all media through the provider's relay instead of looking for a direct path. Avoids probing the local
  /// network, at the cost of a longer path.
  public var relayOnly: Bool

  public init(relayOnly: Bool = false) {
    self.relayOnly = relayOnly
  }
}

public enum RealtimeAgentActivity: String, Sendable {
  case listening, thinking, speaking
}

/// What a live call reports. Transcripts are reported as lengths only, so a shared log never holds what was said.
public enum RealtimeCallEvent: Equatable, Sendable {
  case agentActivity(RealtimeAgentActivity)
  /// The agent was cut off by the caller.
  case interrupted
  /// The agent became audible. `delay` is `nil` when no caller turn came before it, as in a greeting.
  case agentAudioStarted(delay: TimeInterval?)
  case userTranscript(characters: Int)
  case agentResponse(characters: Int)
  /// The agent asked for a tool this app does not offer, and was told so.
  case toolDeclined(name: String)
  /// Whether captured microphone buffers are arriving. They stop when something else takes the audio hardware.
  case microphoneFlowing(Bool)
  case problem(String)
  /// The call is over without `disconnect` having been asked for.
  case disconnected(RealtimeDisconnect)
}

public enum RealtimeDisconnect: Equatable, Sendable {
  case agentEnded(detail: String?)
  case dropped(detail: String?)
}

/// One realtime call at a time over the provider's SDK, behind a seam so the call logic runs without it.
/// The transport owns the audio session while a call is up; nothing else may activate one.
@MainActor
public protocol RealtimeCallTransport: AnyObject, Sendable {
  /// Returns once the agent is ready, with the provider's own timings for the log. Throws when the call could not be
  /// set up or `disconnect` was called meanwhile. `onEvent` may be called from any thread.
  func connect(
    token: String, options: RealtimeCallOptions, onEvent: @escaping @Sendable (RealtimeCallEvent) -> Void
  ) async throws -> String
  func setMicrophoneMuted(_ muted: Bool) async throws
  /// Ends the call or the attempt to start one. Safe to call when there is neither.
  func disconnect() async
}

/// What outlives the app: the notebook test calls reuse, and whether a call on it may still be open on the server.
public struct RealtimeCallRecord: Codable, Equatable, Sendable {
  public var sessionID: String?
  public var mayBeOpen: Bool

  public init(sessionID: String? = nil, mayBeOpen: Bool = false) {
    self.sessionID = sessionID
    self.mayBeOpen = mayBeOpen
  }
}

public protocol RealtimeCallStore: Sendable {
  func load() -> RealtimeCallRecord
  func save(_ record: RealtimeCallRecord)
}

/// Kept per account and server: another account can neither end nor reuse the notebook.
public final class UserDefaultsRealtimeCallStore: RealtimeCallStore, @unchecked Sendable {
  private let defaults: UserDefaults
  private let key: String

  public init(account: VoiceAccount, defaults: UserDefaults = .standard) {
    self.defaults = defaults
    key = "b4m.realtimeCall.\(account.host)|\(account.userID)"
  }

  public func load() -> RealtimeCallRecord {
    guard let data = defaults.data(forKey: key) else { return RealtimeCallRecord() }
    return (try? JSONDecoder().decode(RealtimeCallRecord.self, from: data)) ?? RealtimeCallRecord()
  }

  public func save(_ record: RealtimeCallRecord) {
    guard let data = try? JSONEncoder().encode(record) else { return }
    defaults.set(data, forKey: key)
  }
}
