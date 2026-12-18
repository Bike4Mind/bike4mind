import Foundation
import Observation

/// App-wide navigation state that routes mutate: what is pushed on the single stack above the home screen,
/// and whether the leading drawer is open. Lives in B4MKit so route handling is testable without SwiftUI.
@MainActor
@Observable
public final class AppNavigator {
  /// The stack above its root, the start-of-chat screen. Empty means the user is on that screen.
  public var sessionPath: [SessionsDestination] = []
  /// Whether the leading drawer is open over the home screen. Every route closes it; it never affects
  /// `isShowing(.home)`, which means "home visible, nothing pushed".
  public var isDrawerOpen = false
  /// The composer an App Intent asked for. A new-conversation request is taken by the start-of-chat screen via
  /// `takeNewConversationRequest()`; a session request by that session's screen via `takeComposeRequest`.
  public private(set) var composeRequest: ComposeRequest?
  /// A Safari fallback the view layer should open, then clear with `consumeExternalURL()`.
  public private(set) var externalURL: URL?
  /// The hands-free voice conversation on screen, presented over the whole stack.
  public private(set) var voiceRequest: VoiceRequest?
  /// Whether the shell shows the persistent notebook sidebar (iPad at regular width) instead of the drawer.
  /// Window state, not account state: `reset()` leaves it alone, and it never touches `sessionPath`, so the screen
  /// on show survives a size-class change.
  public private(set) var usesSidebarLayout = false

  /// A route that arrived before the user was signed in (cold-start notification tap). Applied by
  /// `releasePendingRoute()` once the shell is on screen.
  @ObservationIgnored private var pendingRoute: Route?
  /// First turns of conversations this device just started, keyed by session id, until their screen takes them.
  @ObservationIgnored private var openingTurns: [String: QuestTurn] = [:]

  public init() {}

  /// Queues the route until the signed-in shell exists, then applies it.
  public func open(_ route: Route, isShellReady: Bool) {
    guard isShellReady else {
      pendingRoute = route
      return
    }
    apply(route)
  }

  public func releasePendingRoute() {
    guard let route = pendingRoute else { return }
    pendingRoute = nil
    apply(route)
  }

  /// Returns to a signed-out state when a session ends. The navigator outlives sign-out (one per process),
  /// so without this the next account would land on the previous account's screen.
  public func reset() {
    pendingRoute = nil
    sessionPath = []
    isDrawerOpen = false
    composeRequest = nil
    externalURL = nil
    voiceRequest = nil
    openingTurns = [:]
  }

  /// Switches between the sidebar and drawer layouts. A drawer opened at compact width is closed on
  /// widening, since the sidebar replaces it and nothing would be left to dismiss it.
  public func setSidebarLayout(_ isOn: Bool) {
    usesSidebarLayout = isOn
    if isOn { isDrawerOpen = false }
  }

  /// The sidebar row matching the screen on show, derived from `sessionPath` so both layouts share one
  /// stack. A conversation on top wins over whatever it was pushed from.
  public var sidebarSelection: SidebarItem {
    if let id = sessionPath.last?.sessionID { return .notebook(id: id) }
    switch sessionPath.first {
    case nil: return .newChat
    case .sessionList: return .allNotebooks
    case .studio: return .studio
    case .brief: return .brief
    case .artifacts: return .artifacts
    case .lakes, .lake: return .lakes
    case .settings: return .account
    case .session(let session): return .notebook(id: session.id)
    }
  }

  /// Opens the voice conversation over the current screen. A request from the drawer lands on home first so
  /// a new conversation has somewhere to go when it ends; one about a brief lands on that brief instead, so
  /// closing voice returns to it.
  public func startVoiceConversation(_ target: ChatSendRequest.Target, briefID: String? = nil) {
    isDrawerOpen = false
    if let briefID {
      if !isShowing(.brief(id: briefID)) { apply(.brief(id: briefID)) }
    } else if target == .newConversation, !isShowing(.home) {
      sessionPath = []
    }
    voiceRequest = VoiceRequest(target: target, briefID: briefID)
  }

  /// Closes the voice conversation. One that started a new session continues in that session's screen.
  public func endVoiceConversation(startedSessionID: String?) {
    let request = voiceRequest
    voiceRequest = nil
    guard request?.target == .newConversation, let startedSessionID else { return }
    openNewConversation(sessionID: startedSessionID, firstTurn: nil)
  }

  /// Opens a conversation this device just started, handing its screen the first turn.
  public func openNewConversation(sessionID: String, firstTurn: QuestTurn?) {
    openingTurns[sessionID] = firstTurn
    apply(.session(id: sessionID))
  }

  /// Hands the first turn of a just-started conversation to its screen exactly once.
  public func takeOpeningTurn(forSession sessionID: String) -> QuestTurn? {
    openingTurns.removeValue(forKey: sessionID)
  }

  public func apply(_ route: Route) {
    isDrawerOpen = false
    switch route {
    case .home:
      sessionPath = []
    case .sessions:
      sessionPath = [.sessionList]
    case .settings:
      sessionPath = [.settings]
    case .session(let id):
      // A deep link carries only the id; the detail screen loads the transcript and looks the name up.
      showSession(.placeholder(id: id))
    case .compose(let request):
      composeRequest = request
      switch request.target {
      case .newConversation: sessionPath = []
      case .session(let id): showSession(.placeholder(id: id, name: request.sessionName))
      }
    case .media:
      sessionPath = [.studio]
    case .brief(let id):
      sessionPath = [.brief(id: id)]
    case .lakes:
      sessionPath = [.lakes]
    case .lake(let id):
      guard DeepLinkRouter.isValidIdentifier(id) else { return }
      sessionPath = [.lakes, .lake(id: id)]
    case .web(let url):
      externalURL = url
    }
  }

  /// Opens the latest brief (the drawer row), which has no id to route by.
  public func openLatestBrief() {
    isDrawerOpen = false
    sessionPath = [.brief(id: nil)]
  }

  /// Opens the Artifacts list (the drawer row).
  public func openArtifacts() {
    isDrawerOpen = false
    sessionPath = [.artifacts]
  }

  /// Opens the Lakes list (the drawer row).
  public func openLakes() {
    isDrawerOpen = false
    sessionPath = [.lakes]
  }

  /// Pushes a conversation above the current screen (the brief's approval), so Back returns to that screen.
  public func pushSession(id: String) {
    isDrawerOpen = false
    guard sessionPath.last?.sessionID != id else { return }
    sessionPath.append(.session(.placeholder(id: id)))
  }

  /// Pushes a session whose summary is already known (a drawer row), so it is titled at once.
  public func openSession(_ session: SessionSummary) {
    isDrawerOpen = false
    showSession(session)
  }

  /// Pushes the session straight onto the home screen, so back always lands on the start of a new chat.
  private func showSession(_ session: SessionSummary) {
    guard sessionPath.last?.sessionID != session.id else { return }
    sessionPath = [.session(session)]
  }

  /// The pending new-conversation request, if that is what an intent asked for.
  public var newConversationRequest: ComposeRequest? {
    guard let composeRequest, composeRequest.target == .newConversation else { return nil }
    return composeRequest
  }

  /// Hands a new-conversation request to the start-of-chat screen exactly once.
  public func takeNewConversationRequest() -> ComposeRequest? {
    guard let request = newConversationRequest else { return nil }
    composeRequest = nil
    return request
  }

  /// Hands the draft for `sessionID` to its screen exactly once.
  public func takeComposeRequest(forSession sessionID: String) -> ComposeRequest? {
    guard let composeRequest, composeRequest.target == .session(id: sessionID) else { return nil }
    self.composeRequest = nil
    return composeRequest
  }

  public func consumeExternalURL() {
    externalURL = nil
  }

  /// Whether the screen for `route` is what the user is looking at right now. Drives the foreground
  /// notification policy.
  public func isShowing(_ route: Route) -> Bool {
    switch route {
    case .home: return sessionPath.isEmpty
    case .sessions: return sessionPath.last == .sessionList
    case .settings: return sessionPath.last == .settings
    case .session(let id): return sessionPath.last?.sessionID == id
    case .media: return sessionPath.last == .studio
    case .brief(let id): return sessionPath.last == .brief(id: id)
    case .lakes: return sessionPath.last == .lakes
    case .lake(let id): return sessionPath.last == .lake(id: id)
    case .web, .compose: return false
    }
  }
}

/// A screen pushed onto the stack above the home screen.
public enum SessionsDestination: Hashable, Sendable {
  /// The conversation history list.
  case sessionList
  case session(SessionSummary)
  case settings
  /// The Studio gallery (`Route.media`).
  case studio
  /// The Artifacts list (the drawer row).
  case artifacts
  /// A brief by id; a `nil` id is the latest brief (the drawer row).
  case brief(id: String?)
  /// The Lakes list (the drawer row).
  case lakes
  /// One lake's files, pushed above the Lakes list.
  case lake(id: String)

  public var sessionID: String? {
    guard case .session(let session) = self else { return nil }
    return session.id
  }
}

extension SessionSummary {
  /// Stand-in used when only an id is known (deep links). The detail screen needs just the id and looks up
  /// an empty name (see `SessionLookup.name`).
  static func placeholder(id: String, name: String = "") -> SessionSummary {
    SessionSummary(id: id, name: name, lastUsedModel: nil, firstCreated: .distantPast, lastUpdated: .distantPast)
  }
}

/// A row of the notebook sidebar (and drawer), for highlighting the one on show.
public enum SidebarItem: Hashable, Sendable {
  case newChat
  case studio
  case brief
  case artifacts
  case lakes
  case notebook(id: String)
  case allNotebooks
  case account
}

/// A request to show the voice conversation. Identifiable so SwiftUI presents each one fresh.
public struct VoiceRequest: Identifiable, Hashable, Sendable {
  public let id = UUID()
  public let target: ChatSendRequest.Target
  /// The brief to read aloud when the conversation opens, if it was started from one.
  public let briefID: String?

  public init(target: ChatSendRequest.Target, briefID: String? = nil) {
    self.target = target
    self.briefID = briefID
  }
}
