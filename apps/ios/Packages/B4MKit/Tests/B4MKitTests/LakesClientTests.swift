import XCTest

@testable import B4MKit

final class LakesClientTests: XCTestCase {
  private let base = URL(string: "https://app.example.test")!

  private func client(_ transport: FakeTransport) -> LakesClient {
    LakesClient(baseURL: base, tokens: FakeTokens(), transport: transport)
  }

  private func query(_ url: URL?, _ name: String) -> String? {
    url.flatMap { URLComponents(url: $0, resolvingAgainstBaseURL: false)?.queryItems?.first { $0.name == name }?.value }
  }

  func testListLakesMapsBuiltInAndReadOnlyLakes() async throws {
    let transport = FakeTransport { _ in
      (
        200,
        Data(
          #"{"data":[{"id":"l1","name":"Research","file_count":3,"built_in":false,"can_manage":true},{"id":"l2","name":"Docs","file_count":0,"built_in":true,"can_manage":false}],"next_cursor":"c2"}"#
            .utf8)
      )
    }
    let page = try await client(transport).listLakes(cursor: "c1", limit: 100)
    XCTAssertEqual(
      page.items,
      [
        LakeSummary(id: "l1", name: "Research", fileCount: 3, isBuiltIn: false),
        LakeSummary(id: "l2", name: "Docs", fileCount: 0, isBuiltIn: true, canManage: false),
      ])
    XCTAssertEqual(page.nextCursor, "c2")
    let url = await transport.requests.first?.url
    XCTAssertEqual(url?.path(), "/api/v1/data-lakes")
    XCTAssertEqual(query(url, "limit"), "100")
    XCTAssertEqual(query(url, "cursor"), "c1")
    XCTAssertEqual(query(url, "public_lakes"), "followed")
  }

  func testLakeReadsOneLake() async throws {
    let transport = FakeTransport { _ in
      (200, Data(#"{"id":"l1","name":"Research","file_count":2,"built_in":false,"can_manage":false,"slug":"r"}"#.utf8))
    }
    let lake = try await client(transport).lake(id: "l1")
    XCTAssertEqual(lake, LakeSummary(id: "l1", name: "Research", fileCount: 2, isBuiltIn: false, canManage: false))
    let path = await transport.requests.first?.url?.path()
    XCTAssertEqual(path, "/api/v1/data-lakes/l1")
  }

  func testListLakeFilesMapsSnakeCaseAndANullCursor() async throws {
    let transport = FakeTransport { _ in
      (
        200,
        Data(
          #"{"data":[{"id":"f1","file_name":"notes.md","mime_type":"application/octet-stream","file_size":1200,"moderation_status":"clean","ingestion_status":"ready","created_at":"2026-11-02T12:00:00.000Z"},{"id":"f2","file_name":"old.txt","mime_type":"text/plain","file_size":5,"moderation_status":null,"ingestion_status":"not_ingested","created_at":"2026-11-02T12:00:00Z"}],"next_cursor":null}"#
            .utf8)
      )
    }
    let page = try await client(transport).listLakeFiles(lakeID: "l1", cursor: nil, limit: 50)
    XCTAssertNil(page.nextCursor)
    XCTAssertEqual(page.items.map(\.id), ["f1", "f2"])
    let first = try XCTUnwrap(page.items.first)
    XCTAssertEqual(first.fileName, "notes.md")
    XCTAssertEqual(first.fileSize, 1200)
    XCTAssertEqual(first.moderation, .clean)
    XCTAssertEqual(first.ingestionStatus, "ready")
    XCTAssertEqual(first.kind, .markdown)
    XCTAssertEqual(first.createdAt, Date(timeIntervalSince1970: 1_793_620_800))
    XCTAssertEqual(page.items.last?.moderation, .unscanned)
    let url = await transport.requests.first?.url
    XCTAssertEqual(url?.path(), "/api/v1/data-lakes/l1/files")
    XCTAssertEqual(query(url, "limit"), "50")
    XCTAssertNil(query(url, "cursor"))
  }

  func testAFileMissingMimeTypeAndSizeStillDecodes() async throws {
    let transport = FakeTransport { _ in
      (200, Data(#"{"data":[{"id":"f1","file_name":"legacy.md"}],"next_cursor":null}"#.utf8))
    }
    let page = try await client(transport).listLakeFiles(lakeID: "l1", cursor: nil, limit: 50)
    let legacy = try XCTUnwrap(page.items.first)
    XCTAssertEqual(legacy.mimeType, "")
    XCTAssertEqual(legacy.fileSize, 0)
    XCTAssertEqual(legacy.kind, .markdown)
  }

  func testFileDownloadParsesTheSignedURLAndExpiry() async throws {
    let transport = FakeTransport { _ in
      (
        200,
        Data(
          #"{"id":"f1","file_name":"a.png","mime_type":"image/png","file_size":9,"moderation_status":"clean","download_url":"https://files.example.test/a.png?sig=1","download_url_expires_at":"2026-11-02T12:10:00.000Z","created_at":"2026-11-02T12:00:00Z"}"#
            .utf8)
      )
    }
    let download = try await client(transport).fileDownload(lakeID: "l1", fileID: "f1")
    XCTAssertEqual(download.url?.absoluteString, "https://files.example.test/a.png?sig=1")
    XCTAssertEqual(download.expiresAt, Date(timeIntervalSince1970: 1_793_621_400))
    XCTAssertEqual(download.moderation, .clean)
    let path = await transport.requests.first?.url?.path()
    XCTAssertEqual(path, "/api/v1/data-lakes/l1/files/f1/download")
  }

  func testFileDownloadWithoutAURLHasNoExpiry() async throws {
    let transport = FakeTransport { _ in
      (
        200,
        Data(
          #"{"id":"f1","file_name":"a.pdf","mime_type":"application/pdf","file_size":9,"moderation_status":"scanning","download_url":null,"download_url_expires_at":null,"created_at":"2026-11-02T12:00:00Z"}"#
            .utf8)
      )
    }
    let download = try await client(transport).fileDownload(lakeID: "l1", fileID: "f1")
    XCTAssertNil(download.url)
    XCTAssertNil(download.expiresAt)
    XCTAssertEqual(download.moderation, .scanning)
  }

  func testErrorStatusesMapToAPIErrors() async {
    for (status, expected) in [(403, APIError.forbidden), (404, .notFound)] {
      let transport = FakeTransport { _ in (status, Data(#"{"error":"nope"}"#.utf8)) }
      do {
        _ = try await client(transport).listLakeFiles(lakeID: "l1", cursor: nil, limit: 50)
        XCTFail("expected \(expected)")
      } catch {
        XCTAssertEqual(error as? APIError, expected)
      }
    }
  }

  func testABadCursorFails() async {
    let transport = FakeTransport { _ in (422, Data(#"{"error":"Invalid cursor"}"#.utf8)) }
    do {
      _ = try await client(transport).listLakeFiles(lakeID: "l1", cursor: "stale", limit: 50)
      XCTFail("expected failure")
    } catch {
      XCTAssertEqual(error as? APIError, APIError(status: 422))
    }
  }

  func testMalformedBodyIsReported() async {
    let transport = FakeTransport { _ in (200, Data(#"{"data":"nope"}"#.utf8)) }
    do {
      _ = try await client(transport).listLakes(cursor: nil, limit: 100)
      XCTFail("expected failure")
    } catch {
      XCTAssertEqual(error as? APIError, .malformedResponse)
    }
  }

  func testKindTable() {
    let cases: [(String, String, LakeFileKind)] = [
      ("text/markdown", "a.md", .markdown),
      ("application/octet-stream", "a.md", .markdown),
      ("text/plain", "a.md", .markdown),
      ("text/plain", "a.txt", .text),
      ("application/json", "a.json", .text),
      ("image/png", "a.png", .image),
      ("image/svg+xml", "a.svg", .other),
      ("application/pdf", "a.pdf", .pdf),
      ("application/zip", "a.zip", .other),
      ("", "scan.pdf", .pdf),
      ("", "archive", .other),
    ]
    for (mime, name, kind) in cases {
      XCTAssertEqual(LakeFileKind(mimeType: mime, fileName: name), kind, "\(mime) \(name)")
    }
  }
}
