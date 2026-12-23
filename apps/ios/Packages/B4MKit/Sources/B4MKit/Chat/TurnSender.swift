import Foundation

/// Sends one chat message through `POST /api/v1/turns`, creating the session first for a new conversation.
/// Shared by `APIClient.sendChatMessage` and `CaptureClient.sendSessionMessage`.
struct TurnSender: Sendable {
  private let requester: AuthorizedRequester
  private let model: DefaultChatModel
  private let now: @Sendable () -> Date

  init(requester: AuthorizedRequester, now: @escaping @Sendable () -> Date = { Date() }) {
    self.requester = requester
    self.model = DefaultChatModel(requester: requester, now: now)
    self.now = now
  }

  /// The turns answer is returned unparsed, whatever its status, so a caller can map a refusal its own way.
  func send(_ request: ChatSendRequest) async throws -> (sessionID: String, response: AuthorizedRequester.Response) {
    let (requester, isCurrent) = try await admit()
    let modelID = try await model.modelID(requester: requester)
    var createdSessionID: String?
    let sessionID: String
    switch request.target {
    case .session(let id):
      sessionID = id
    case .newConversation:
      let created = try await requester.send(
        method: "POST", path: "api/v1/sessions", jsonBody: try ChatSendWire.sessionBody(now: now()))
      sessionID = try ChatSendWire.createdSessionID(status: created.status, body: created.body)
      createdSessionID = sessionID
    }

    let response = try await requester.send(
      method: "POST", path: "api/v1/turns",
      jsonBody: try ChatSendWire.turnBody(
        sessionID: sessionID, message: request.message, model: modelID, fileIDs: request.fileIDs),
      until: ChatSendWire.endsRead)
    if response.status == 400 { await model.invalidate() }
    // A 4xx was refused before any turn existed, so the empty session would only clutter the list. A 5xx or
    // a lost connection may follow a turn that was created, so those keep it.
    if let createdSessionID, (400..<500).contains(response.status) {
      _ = try? await requester.send(method: "DELETE", path: "api/sessions/\(createdSessionID)")
    }
    guard await isCurrent() else { throw APIError.signedOut }
    return (sessionID, response)
  }

  /// Every request in one send uses the credential owner and server captured before the first read.
  @MainActor
  private func admit() throws -> (AuthorizedRequester, @MainActor @Sendable () -> Bool) {
    guard let auth = requester.tokens as? AuthController else { return (requester, { true }) }
    let session = auth.captureSession()
    guard session.environment.baseURL == requester.baseURL, auth.isCurrent(session) else {
      throw APIError.signedOut
    }
    return (
      AuthorizedRequester(
        baseURL: requester.baseURL, tokens: auth.scopedTokens(for: session), transport: requester.transport),
      { auth.isCurrent(session) }
    )
  }
}
