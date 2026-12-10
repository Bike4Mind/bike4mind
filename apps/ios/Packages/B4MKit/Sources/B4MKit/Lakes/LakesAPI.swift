import Foundation
import os

/// What the Lakes browser asks of the backend.
public protocol LakesAPI: Sendable {
  func listLakes(cursor: String?, limit: Int) async throws -> Page<LakeSummary>
  func lake(id: String) async throws -> LakeSummary
  func listLakeFiles(lakeID: String, cursor: String?, limit: Int) async throws -> Page<LakeFile>
  /// Re-read on every open rather than caching: the URL is short-lived and stays `nil` until the scan is clean.
  func fileDownload(lakeID: String, fileID: String) async throws -> LakeFileDownload
}

/// Hand-written client over `AuthorizedRequester`, the same shape as `CaptureClient`.
///
/// Routes, all public contracts in `b4m-core/common/src/api-contract/contracts/dataLakes.contract.ts`:
/// - `GET /api/v1/data-lakes`                               listDataLakes
/// - `GET /api/v1/data-lakes/{id}`                          getDataLake
/// - `GET /api/v1/data-lakes/{id}/files`                    listDataLakeFiles (limit <= 100)
/// - `GET /api/v1/data-lakes/{id}/files/{file_id}/download` getDataLakeFileDownload
///
/// Keep in sync with those contracts. They move into `B4MClient` when the generator's operation filter takes them.
public struct LakesClient: LakesAPI {
  private let requester: AuthorizedRequester

  public init(baseURL: URL, tokens: any AccessTokenProviding, transport: any HTTPTransport = URLSessionTransport()) {
    requester = AuthorizedRequester(baseURL: baseURL, tokens: tokens, transport: transport)
  }

  // MARK: - Wire types

  private struct LakeReply: Decodable {
    let id: String
    let name: String
    let fileCount: Int
    let builtIn: Bool
    let canManage: Bool

    var summary: LakeSummary {
      LakeSummary(id: id, name: name, fileCount: fileCount, isBuiltIn: builtIn, canManage: canManage)
    }
  }

  private struct LakeListReply: Decodable {
    let data: [LakeReply]
    let nextCursor: String?
  }

  private struct FileReply: Decodable {
    let id: String
    let fileName: String
    let mimeType: String?
    let fileSize: Double?
    let moderationStatus: String?
    let ingestionStatus: String?
    let downloadUrl: String?
    let downloadUrlExpiresAt: String?
    let createdAt: String?
  }

  private struct FileListReply: Decodable {
    let data: [FileReply]
    let nextCursor: String?
  }

  // MARK: - Operations

  public func listLakes(cursor: String?, limit: Int) async throws -> Page<LakeSummary> {
    // `followed` matches the web list: public lakes appear only once followed, not every public lake.
    let query = Self.pageQuery(cursor: cursor, limit: limit) + [URLQueryItem(name: "public_lakes", value: "followed")]
    let response = try await requester.send(method: "GET", path: "api/v1/data-lakes", query: query)
    let reply = try Self.decode(LakeListReply.self, response)
    return Page(items: reply.data.map(\.summary), nextCursor: reply.nextCursor)
  }

  public func lake(id: String) async throws -> LakeSummary {
    let response = try await requester.send(method: "GET", path: "api/v1/data-lakes/\(id)")
    return try Self.decode(LakeReply.self, response).summary
  }

  public func listLakeFiles(lakeID: String, cursor: String?, limit: Int) async throws -> Page<LakeFile> {
    let response = try await requester.send(
      method: "GET", path: "api/v1/data-lakes/\(lakeID)/files", query: Self.pageQuery(cursor: cursor, limit: limit))
    let reply = try Self.decode(FileListReply.self, response)
    return Page(items: reply.data.map(Self.file), nextCursor: reply.nextCursor)
  }

  public func fileDownload(lakeID: String, fileID: String) async throws -> LakeFileDownload {
    let response = try await requester.send(
      method: "GET", path: "api/v1/data-lakes/\(lakeID)/files/\(fileID)/download")
    let reply = try Self.decode(FileReply.self, response)
    let url = reply.downloadUrl.flatMap(URL.init(string:))
    let expiresAt = reply.downloadUrlExpiresAt.flatMap { try? LenientISO8601DateTranscoder().decode($0) }
    return LakeFileDownload(
      fileID: reply.id, fileName: reply.fileName, mimeType: reply.mimeType ?? "",
      moderation: Self.moderation(reply.moderationStatus), url: url, expiresAt: url == nil ? nil : expiresAt)
  }

  // MARK: - Helpers

  private static let logger = Logger(subsystem: "com.bike4mind.app", category: "lakes")

  private static func pageQuery(cursor: String?, limit: Int) -> [URLQueryItem] {
    var query = [URLQueryItem(name: "limit", value: String(limit))]
    if let cursor { query.append(URLQueryItem(name: "cursor", value: cursor)) }
    return query
  }

  private static func decode<T: Decodable>(_ type: T.Type, _ response: AuthorizedRequester.Response) throws -> T {
    guard response.status == 200 else { throw APIError(status: response.status) }
    let decoder = JSONDecoder()
    decoder.keyDecodingStrategy = .convertFromSnakeCase
    guard let reply = try? decoder.decode(type, from: response.body) else { throw APIError.malformedResponse }
    return reply
  }

  private static func file(_ reply: FileReply) -> LakeFile {
    LakeFile(
      id: reply.id, fileName: reply.fileName, mimeType: reply.mimeType ?? "", fileSize: Int(reply.fileSize ?? 0),
      createdAt: reply.createdAt.flatMap { try? LenientISO8601DateTranscoder().decode($0) },
      moderation: moderation(reply.moderationStatus), ingestionStatus: reply.ingestionStatus ?? "not_ingested")
  }

  private static func moderation(_ raw: String?) -> RemoteFileStatus {
    guard let raw else { return .unscanned }
    guard let status = RemoteFileStatus(rawValue: raw) else {
      logger.notice("Unknown file moderation status \(raw, privacy: .public); treating it as pending")
      return .pending
    }
    return status
  }
}
