import Foundation

/// What the server hands out for one realtime voice call. The call itself runs between the device and the provider.
public struct RealtimeCallGrant: Equatable, Sendable {
  /// The notebook whose credit hold this call opened. `end` settles it.
  public let sessionID: String
  public let isNewSession: Bool
  /// Single-use credential for the provider. Never log it.
  public let conversationToken: String

  public init(sessionID: String, isNewSession: Bool, conversationToken: String) {
    self.sessionID = sessionID
    self.isNewSession = isNewSession
    self.conversationToken = conversationToken
  }
}

public enum RealtimeCallAPIError: Error, Equatable, Sendable {
  /// The server answered with an error. `message` is its own text: feature off, call limit, credits.
  case rejected(status: Int, message: String?)
  case offline
  case signedOut
  case malformedResponse
}

/// Starts, bills and ends realtime voice calls. Every method throws `RealtimeCallAPIError`, or `CancellationError`.
public protocol RealtimeCallAPI: Sendable {
  /// Opens a call billed to `sessionID`, or to a new notebook when it is `nil`.
  func start(sessionID: String?) async throws -> RealtimeCallGrant
  /// Marks the call live. Billing runs to the last one the server received.
  func reportActivity(sessionID: String) async throws
  /// Settles whatever hold the notebook has open, so it must finish before the next call on it starts.
  func end(sessionID: String) async throws
}

/// Hand-written client: these routes are not published, so the generated client has none of them.
public struct RealtimeCallClient: RealtimeCallAPI {
  private let requester: AuthorizedRequester

  public init(baseURL: URL, tokens: any AccessTokenProviding, transport: any HTTPTransport = URLSessionTransport()) {
    requester = AuthorizedRequester(baseURL: baseURL, tokens: tokens, transport: transport)
  }

  public func start(sessionID: String?) async throws -> RealtimeCallGrant {
    let body: Data
    do {
      body = try JSONEncoder().encode(RealtimeCallWire.StartBody(sessionId: sessionID))
    } catch {
      throw RealtimeCallAPIError.malformedResponse
    }
    let response = try await post(RealtimeCallWire.startPath, body: body)
    return try RealtimeCallWire.grant(response.body)
  }

  public func reportActivity(sessionID: String) async throws {
    _ = try await post(RealtimeCallWire.activityPath(sessionID), body: RealtimeCallWire.emptyBody)
  }

  public func end(sessionID: String) async throws {
    _ = try await post(RealtimeCallWire.endPath(sessionID), body: RealtimeCallWire.emptyBody)
  }

  private func post(_ path: String, body: Data) async throws -> AuthorizedRequester.Response {
    let response: AuthorizedRequester.Response
    do {
      response = try await requester.send(method: "POST", path: path, jsonBody: body)
    } catch let error as APIError {
      throw RealtimeCallWire.error(from: error)
    }
    guard (200..<300).contains(response.status) else {
      throw RealtimeCallAPIError.rejected(
        status: response.status, message: RealtimeCallWire.errorMessage(in: response.body))
    }
    return response
  }
}

/// Wire format. Keep in sync with apps/client/pages/api/voice/realtime/sessions.ts and
/// apps/client/pages/api/voice/v2/sessions/[id]/{activity,end}.ts.
enum RealtimeCallWire {
  static let startPath = "api/voice/realtime/sessions"
  static func activityPath(_ sessionID: String) -> String { "api/voice/v2/sessions/\(sessionID)/activity" }
  static func endPath(_ sessionID: String) -> String { "api/voice/v2/sessions/\(sessionID)/end" }
  static let emptyBody = Data("{}".utf8)

  struct StartBody: Encodable {
    /// Left out of the JSON when `nil`; the server rejects an explicit null.
    let sessionId: String?
  }

  private struct StartResponse: Decodable {
    let sessionId: String
    let isNewSession: Bool
    let conversationToken: String
  }

  private struct ErrorResponse: Decodable {
    let error: String?
  }

  static func grant(_ body: Data) throws -> RealtimeCallGrant {
    guard let response = try? JSONDecoder().decode(StartResponse.self, from: body),
      !response.sessionId.isEmpty, !response.conversationToken.isEmpty
    else { throw RealtimeCallAPIError.malformedResponse }
    return RealtimeCallGrant(
      sessionID: response.sessionId, isNewSession: response.isNewSession,
      conversationToken: response.conversationToken)
  }

  static func errorMessage(in body: Data) -> String? {
    (try? JSONDecoder().decode(ErrorResponse.self, from: body))?.error
  }

  static func error(from apiError: APIError) -> RealtimeCallAPIError {
    switch apiError {
    case .signedOut: .signedOut
    case .offline: .offline
    case .rateLimited: .rejected(status: 429, message: nil)
    case .forbidden: .rejected(status: 403, message: nil)
    case .notFound: .rejected(status: 404, message: nil)
    case .conflict: .rejected(status: 409, message: nil)
    case .upgradeRequired: .rejected(status: 426, message: nil)
    case .server(let status): .rejected(status: status, message: nil)
    case .malformedResponse: .malformedResponse
    }
  }
}
