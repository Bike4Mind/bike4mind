import Foundation
import os

/// The presigned upload the server minted for one file. `uploadURL` is a one-shot S3 PUT whose signature
/// binds the exact byte count and expires at `expiresAt` (ten minutes on the server today).
public struct UploadTicket: Hashable, Sendable, Codable {
  public let fileID: String
  public let uploadURL: URL
  public let expiresAt: Date

  public init(fileID: String, uploadURL: URL, expiresAt: Date) {
    self.fileID = fileID
    self.uploadURL = uploadURL
    self.expiresAt = expiresAt
  }
}

/// The server's scan state of an uploaded file; a file is usable once it is `clean`.
public enum RemoteFileStatus: String, Sendable, Equatable {
  case pending, scanning, clean, blocked
  /// A record that predates scanning (`moderationStatus: null`); usable.
  case unscanned
}

public struct LakeSummary: Identifiable, Hashable, Sendable, Codable {
  public let id: String
  public let name: String
  public let fileCount: Int
  /// Built-in lakes are platform-owned and read-only, so they are never offered as a destination.
  public let isBuiltIn: Bool
  /// False for a lake the user can only read: filing into it is refused.
  public let canManage: Bool

  public init(id: String, name: String, fileCount: Int, isBuiltIn: Bool, canManage: Bool = true) {
    self.id = id
    self.name = name
    self.fileCount = fileCount
    self.isBuiltIn = isBuiltIn
    self.canManage = canManage
  }

  public init(from decoder: any Decoder) throws {
    let container = try decoder.container(keyedBy: CodingKeys.self)
    id = try container.decode(String.self, forKey: .id)
    name = try container.decode(String.self, forKey: .name)
    fileCount = try container.decode(Int.self, forKey: .fileCount)
    isBuiltIn = try container.decode(Bool.self, forKey: .isBuiltIn)
    // Absent in summaries encoded before the field existed.
    canManage = try container.decodeIfPresent(Bool.self, forKey: .canManage) ?? true
  }
}

/// The server refused the request on its merits (HTTP 400/422); `message` is its explanation, safe to show.
public enum CaptureError: Error, Equatable, Sendable {
  case rejected(message: String)
  /// The chat turn that carries a session capture was refused up front (out of credits, spend cap).
  case turnRefused(message: String?)
  case blocked
  case payloadMissing
  /// An earlier send may have reached the server and the session is too long to check; sending again could
  /// duplicate the turn (and its credit charge), so the user decides.
  case deliveryUnknown
}

/// Whether a session already holds the turn a capture tried to send.
public enum SentTurnLookup: Equatable, Sendable {
  case found(questID: String)
  case failed(message: String?)
  case notFound
  /// The session's recent turns could not all be read.
  case inconclusive
}

/// The two calls any client needs to put a file on the server: mint an upload, then wait for the scan.
public protocol FileUploading: Sendable {
  func createUpload(fileName: String, mimeType: String, byteCount: Int) async throws -> UploadTicket
  func fileStatus(fileID: String) async throws -> RemoteFileStatus
}

/// Everything capture asks of the backend. Hand-written: these are public `/api/v1` contracts that the
/// generated client's operation filter does not include yet (see `CaptureClient`).
public protocol CaptureAPI: FileUploading {
  func createUpload(fileName: String, mimeType: String, byteCount: Int) async throws -> UploadTicket
  func fileStatus(fileID: String) async throws -> RemoteFileStatus
  func setNotes(fileID: String, notes: String) async throws
  func listLakes(cursor: String?, limit: Int) async throws -> Page<LakeSummary>
  /// Idempotent: adding an existing member succeeds.
  func addFileToLake(lakeID: String, fileID: String) async throws
  /// Sends a chat turn into `sessionID` carrying the uploaded files. Not idempotent.
  func sendSessionMessage(sessionID: String, message: String, fileIDs: [String]) async throws
  /// Looks for a turn in `sessionID` whose prompt is `message`, created at or after `sentAfter`. The turns
  /// route takes no idempotency key, so prompt plus time window is the only reconciliation available.
  func findSentTurn(sessionID: String, message: String, sentAfter: Date) async throws -> SentTurnLookup
}

/// Hand-written client over `AuthorizedRequester` (bearer, one 401 retry, sign-out on the second).
///
/// Routes, all public contracts in `b4m-core/common/src/api-contract/contracts`:
/// - `POST  /api/v1/files`                           createFileUpload (files.contract.ts)
/// - `GET   /api/v1/files/{id}`                      getFile
/// - `PATCH /api/v1/files/{id}`                      updateFile (`notes`)
/// - `GET   /api/v1/data-lakes`                      listDataLakes (dataLakes.contract.ts)
/// - `POST  /api/v1/data-lakes/{id}/files/{file_id}` addDataLakeFile
/// - `POST  /api/v1/turns`                           createSessionTurn with `message_file_ids` (sessionTurns.contract.ts)
/// - `GET   /api/v1/sessions/{id}/quests`            listSessionQuests (oldest first)
/// - `POST  /api/v1/delegations`                     createDelegation (`DelegationSubmitting`)
/// - `POST  /api/v1/obligations`                     handOffObligation (obligations.contract.ts)
/// - `PATCH /api/v1/obligations/{id}`                updateObligation (`ObligationHandingOff`)
///
/// Keep in sync with those contracts. They move into `B4MClient` (and behind `B4MAPI`) when the generator's
/// operation filter takes them.
public struct CaptureClient: CaptureAPI, DelegationSubmitting, ObligationHandingOff {
  private let requester: AuthorizedRequester
  private let sender: TurnSender

  public init(baseURL: URL, tokens: any AccessTokenProviding, transport: any HTTPTransport = URLSessionTransport()) {
    requester = AuthorizedRequester(baseURL: baseURL, tokens: tokens, transport: transport)
    sender = TurnSender(requester: requester)
  }

  // MARK: - Wire types

  private struct CreateUploadBody: Encodable {
    let fileName: String
    let mimeType: String
    let fileSize: Int
  }

  private struct CreateUploadReply: Decodable {
    let id: String
    let uploadUrl: String
    let uploadUrlExpiresAt: String
  }

  private struct FileReply: Decodable {
    let moderationStatus: String?
  }

  private struct NotesBody: Encodable {
    let notes: String
  }

  private struct DelegationBody: Encodable {
    let intent: String
    let url: String?
    let text: String?
    let fileIds: [String]?
  }

  private struct HandOffBody: Encodable {
    let fileId: String
    let text: String?
  }

  private struct LakeListReply: Decodable {
    struct Lake: Decodable {
      let id: String
      let name: String
      let fileCount: Int
      let builtIn: Bool
      let canManage: Bool
    }
    let data: [Lake]
    let nextCursor: String?
  }

  private struct ErrorReply: Decodable {
    let error: String?
  }

  private struct QuestListReply: Decodable {
    struct Quest: Decodable {
      let id: String
      let prompt: String?
      let createdAt: String?
      let type: String?
      let reply: String?
    }
    let data: [Quest]
    let nextCursor: String?
  }

  /// Pages read when reconciling a send. The list runs oldest-first, so a session longer than this cannot
  /// be checked and the lookup reports `.inconclusive`.
  static let maxReconcilePages = 10

  // MARK: - Operations

  public func createUpload(fileName: String, mimeType: String, byteCount: Int) async throws -> UploadTicket {
    let body = try Self.encode(CreateUploadBody(fileName: fileName, mimeType: mimeType, fileSize: byteCount))
    let response = try await requester.send(method: "POST", path: "api/v1/files", jsonBody: body)
    try Self.require(201, response)
    guard let reply = try? Self.decoder.decode(CreateUploadReply.self, from: response.body),
      let url = URL(string: reply.uploadUrl),
      let expiresAt = (try? LenientISO8601DateTranscoder().decode(reply.uploadUrlExpiresAt))
    else { throw APIError.malformedResponse }
    return UploadTicket(fileID: reply.id, uploadURL: url, expiresAt: expiresAt)
  }

  public func fileStatus(fileID: String) async throws -> RemoteFileStatus {
    let response = try await requester.send(method: "GET", path: "api/v1/files/\(fileID)")
    try Self.require(200, response)
    guard let reply = try? Self.decoder.decode(FileReply.self, from: response.body) else {
      throw APIError.malformedResponse
    }
    guard let raw = reply.moderationStatus else { return .unscanned }
    guard let status = RemoteFileStatus(rawValue: raw) else {
      Self.logger.notice("Unknown file moderation status \(raw, privacy: .public); treating it as pending")
      return .pending
    }
    return status
  }

  public func setNotes(fileID: String, notes: String) async throws {
    let response = try await requester.send(
      method: "PATCH", path: "api/v1/files/\(fileID)", jsonBody: try Self.encode(NotesBody(notes: notes)))
    try Self.require(200, response)
  }

  public func listLakes(cursor: String?, limit: Int) async throws -> Page<LakeSummary> {
    var query = [URLQueryItem(name: "limit", value: String(limit))]
    if let cursor { query.append(URLQueryItem(name: "cursor", value: cursor)) }
    let response = try await requester.send(method: "GET", path: "api/v1/data-lakes", query: query)
    try Self.require(200, response)
    guard let reply = try? Self.decoder.decode(LakeListReply.self, from: response.body) else {
      throw APIError.malformedResponse
    }
    let lakes = reply.data.map {
      LakeSummary(
        id: $0.id, name: $0.name, fileCount: $0.fileCount, isBuiltIn: $0.builtIn, canManage: $0.canManage)
    }
    return Page(items: lakes, nextCursor: reply.nextCursor)
  }

  public func addFileToLake(lakeID: String, fileID: String) async throws {
    let response = try await requester.send(method: "POST", path: "api/v1/data-lakes/\(lakeID)/files/\(fileID)")
    try Self.require(200, response)
  }

  public func sendSessionMessage(sessionID: String, message: String, fileIDs: [String]) async throws {
    let (_, response) = try await sender.send(
      ChatSendRequest(message: message, target: .session(sessionID), fileIDs: fileIDs))
    if response.status == 400 || response.status == 422 { throw Self.rejection(response) }
    let receipt = try ChatSendWire.receipt(status: response.status, body: response.body, sessionID: sessionID)
    if receipt.isRefused { throw CaptureError.turnRefused(message: receipt.message) }
  }

  public func findSentTurn(sessionID: String, message: String, sentAfter: Date) async throws -> SentTurnLookup {
    let wanted = message.trimmingCharacters(in: .whitespacesAndNewlines)
    let dates = LenientISO8601DateTranscoder()
    var cursor: String?
    for _ in 0..<Self.maxReconcilePages {
      var query = [URLQueryItem(name: "limit", value: "100")]
      if let cursor { query.append(URLQueryItem(name: "cursor", value: cursor)) }
      let response = try await requester.send(method: "GET", path: "api/v1/sessions/\(sessionID)/quests", query: query)
      try Self.require(200, response)
      guard let reply = try? Self.decoder.decode(QuestListReply.self, from: response.body) else {
        throw APIError.malformedResponse
      }
      let match = reply.data.first { quest in
        guard quest.prompt?.trimmingCharacters(in: .whitespacesAndNewlines) == wanted else { return false }
        guard let created = quest.createdAt.flatMap({ try? dates.decode($0) }) else { return true }
        return created >= sentAfter
      }
      if let match {
        return match.type == "error" ? .failed(message: match.reply) : .found(questID: match.id)
      }
      guard let next = reply.nextCursor else { return .notFound }
      cursor = next
    }
    return .inconclusive
  }

  public func delegate(_ request: DelegationRequest) async throws {
    let body = try Self.encode(
      DelegationBody(
        intent: request.intent, url: request.url?.absoluteString, text: request.text,
        fileIds: request.fileIDs.isEmpty ? nil : request.fileIDs))
    let response = try await requester.send(method: "POST", path: "api/v1/delegations", jsonBody: body)
    try Self.require(202, response)
  }

  public func handOff(fileID: String, text: String?) async throws -> Obligation {
    let body = try Self.encode(HandOffBody(fileId: fileID, text: text))
    let response = try await requester.send(method: "POST", path: "api/v1/obligations", jsonBody: body)
    if response.status == 409 { throw ObligationError.stillChecking }
    return try Self.obligation(from: response, accepting: [200, 201])
  }

  public func update(id: String, patch: ObligationPatch) async throws -> Obligation {
    let response = try await requester.send(
      method: "PATCH", path: "api/v1/obligations/\(id)", jsonBody: try Self.encode(patch))
    if response.status == 409 { throw ObligationError.dismissed }
    return try Self.obligation(from: response, accepting: [200])
  }

  // MARK: - Helpers

  private static func obligation(
    from response: AuthorizedRequester.Response, accepting: Set<Int>
  ) throws
    -> Obligation
  {
    guard accepting.contains(response.status) else {
      if [400, 422, 502].contains(response.status), case .rejected(let message) = rejection(response) {
        throw ObligationError.rejected(message: message)
      }
      throw APIError(status: response.status)
    }
    guard let obligation = try? JSONDecoder().decode(Obligation.self, from: response.body) else {
      throw APIError.malformedResponse
    }
    return obligation
  }

  private static let logger = Logger(subsystem: "com.bike4mind.app", category: "capture")

  private static func encode(_ value: some Encodable) throws -> Data {
    let encoder = JSONEncoder()
    encoder.keyEncodingStrategy = .convertToSnakeCase
    encoder.outputFormatting = .sortedKeys
    return try encoder.encode(value)
  }

  private static var decoder: JSONDecoder {
    let decoder = JSONDecoder()
    decoder.keyDecodingStrategy = .convertFromSnakeCase
    return decoder
  }

  private static func require(_ status: Int, _ response: AuthorizedRequester.Response) throws {
    if response.status == status { return }
    if response.status == 400 || response.status == 422 { throw rejection(response) }
    throw APIError(status: response.status)
  }

  private static func rejection(_ response: AuthorizedRequester.Response) -> CaptureError {
    let message = (try? Self.decoder.decode(ErrorReply.self, from: response.body))?.error
    return .rejected(message: message ?? "The server could not accept this.")
  }
}
