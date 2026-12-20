import XCTest

@testable import B4MKit

final class CaptureClientTests: XCTestCase {
  private let base = URL(string: "https://app.example.test")!

  private func client(_ transport: FakeTransport, tokens: FakeTokens = FakeTokens()) -> CaptureClient {
    CaptureClient(baseURL: base, tokens: tokens, transport: transport)
  }

  private func json(_ request: URLRequest) throws -> [String: Any] {
    try XCTUnwrap(JSONSerialization.jsonObject(with: XCTUnwrap(request.httpBody)) as? [String: Any])
  }

  func testCreateUploadPostsTheContractBodyAndParsesTheTicket() async throws {
    let transport = FakeTransport { _ in
      (
        201,
        Data(
          #"{"id":"f1","upload_url":"https://bucket.s3.amazonaws.com/k?X-Amz-Signature=abc","upload_url_expires_at":"2026-11-02T12:10:00.000Z"}"#
            .utf8)
      )
    }
    let ticket = try await client(transport).createUpload(
      fileName: "a b.pdf", mimeType: "application/pdf", byteCount: 42)

    XCTAssertEqual(ticket.fileID, "f1")
    XCTAssertEqual(ticket.uploadURL.host(), "bucket.s3.amazonaws.com")
    XCTAssertEqual(ticket.expiresAt, Date(timeIntervalSince1970: 1_793_621_400))
    let requests = await transport.requests
    let request = try XCTUnwrap(requests.first)
    XCTAssertEqual(request.httpMethod, "POST")
    XCTAssertEqual(request.url?.path(), "/api/v1/files")
    XCTAssertEqual(request.value(forHTTPHeaderField: "Authorization"), "Bearer token-1")
    let body = try json(request)
    XCTAssertEqual(body["file_name"] as? String, "a b.pdf")
    XCTAssertEqual(body["mime_type"] as? String, "application/pdf")
    XCTAssertEqual(body["file_size"] as? Int, 42)
  }

  func testDelegatePostsTheSnakeCaseBody() async throws {
    let transport = FakeTransport { _ in (202, Data(#"{"id":"d1","status":"pending"}"#.utf8)) }
    try await client(transport).delegate(
      DelegationRequest(
        intent: "handle this", url: URL(string: "https://example.test/a"), text: nil, fileIDs: ["f1", "f2"]))
    let requests = await transport.requests
    let request = try XCTUnwrap(requests.first)
    XCTAssertEqual(request.httpMethod, "POST")
    XCTAssertEqual(request.url?.path(), "/api/v1/delegations")
    let body = try json(request)
    XCTAssertEqual(body["intent"] as? String, "handle this")
    XCTAssertEqual(body["url"] as? String, "https://example.test/a")
    XCTAssertEqual(body["file_ids"] as? [String], ["f1", "f2"])
    XCTAssertNil(body["text"])
  }

  func testDelegateOmitsEmptyFileIDs() async throws {
    let transport = FakeTransport { _ in (202, Data("{}".utf8)) }
    try await client(transport).delegate(DelegationRequest(intent: "x", url: nil, text: "hi", fileIDs: []))
    let requests = await transport.requests
    let body = try json(try XCTUnwrap(requests.first))
    XCTAssertEqual(body["text"] as? String, "hi")
    XCTAssertNil(body["file_ids"])
  }

  func testDelegateMapsRejectionAndOtherStatuses() async {
    let rejecting = FakeTransport { _ in (422, Data(#"{"error":"intent is required"}"#.utf8)) }
    do {
      try await client(rejecting).delegate(DelegationRequest(intent: "x", url: nil, text: "t", fileIDs: []))
      XCTFail("expected failure")
    } catch {
      XCTAssertEqual(error as? CaptureError, .rejected(message: "intent is required"))
    }
    let limited = FakeTransport { _ in (429, Data()) }
    do {
      try await client(limited).delegate(DelegationRequest(intent: "x", url: nil, text: "t", fileIDs: []))
      XCTFail("expected failure")
    } catch {
      XCTAssertEqual(error as? APIError, APIError(status: 429))
    }
  }

  func testCreateUploadSurfacesAStorageRefusalWithTheServersMessage() async {
    let transport = FakeTransport { _ in
      (400, Data(#"{"error":"File size exceeds maximum file size","errorCode":"file_too_large"}"#.utf8))
    }
    do {
      _ = try await client(transport).createUpload(fileName: "x", mimeType: "x/y", byteCount: 1)
      XCTFail("expected failure")
    } catch {
      XCTAssertEqual(error as? CaptureError, .rejected(message: "File size exceeds maximum file size"))
    }
  }

  func testCreateUploadRejectsAnUnreadableTicket() async {
    let transport = FakeTransport { _ in (201, Data(#"{"id":"f1"}"#.utf8)) }
    do {
      _ = try await client(transport).createUpload(fileName: "x", mimeType: "x/y", byteCount: 1)
      XCTFail("expected failure")
    } catch {
      XCTAssertEqual(error as? APIError, .malformedResponse)
    }
  }

  func testFileStatusMapsModerationStates() async throws {
    for (raw, expected) in [
      ("pending", RemoteFileStatus.pending), ("scanning", .scanning), ("clean", .clean), ("blocked", .blocked),
    ] {
      let transport = FakeTransport { _ in (200, Data(#"{"id":"f1","moderation_status":"\#(raw)"}"#.utf8)) }
      let status = try await client(transport).fileStatus(fileID: "f1")
      XCTAssertEqual(status, expected)
      let requests = await transport.requests
      XCTAssertEqual(requests.first?.httpMethod, "GET")
      XCTAssertEqual(requests.first?.url?.path(), "/api/v1/files/f1")
    }
    let legacy = FakeTransport { _ in (200, Data(#"{"id":"f1","moderation_status":null}"#.utf8)) }
    let legacyStatus = try await client(legacy).fileStatus(fileID: "f1")
    XCTAssertEqual(legacyStatus, .unscanned)
  }

  func testSetNotesPatchesTheFile() async throws {
    let transport = FakeTransport { _ in (200, Data("{}".utf8)) }
    try await client(transport).setNotes(fileID: "f1", notes: "from the trail")
    let requests = await transport.requests
    let request = try XCTUnwrap(requests.first)
    XCTAssertEqual(request.httpMethod, "PATCH")
    XCTAssertEqual(request.url?.path(), "/api/v1/files/f1")
    XCTAssertEqual(try json(request)["notes"] as? String, "from the trail")
  }

  func testListLakesSendsPaginationAndMapsTheFields() async throws {
    let transport = FakeTransport { _ in
      (
        200,
        Data(
          #"{"data":[{"id":"l1","name":"Research","slug":"research","file_count":3,"built_in":false,"can_manage":true},{"id":"l2","name":"Docs","slug":"docs","file_count":0,"built_in":true,"can_manage":false}],"next_cursor":"c2"}"#
            .utf8)
      )
    }
    let page = try await client(transport).listLakes(cursor: "c1", limit: 50)
    XCTAssertEqual(
      page.items,
      [
        LakeSummary(id: "l1", name: "Research", fileCount: 3, isBuiltIn: false),
        LakeSummary(id: "l2", name: "Docs", fileCount: 0, isBuiltIn: true, canManage: false),
      ])
    XCTAssertEqual(page.nextCursor, "c2")
    let requests = await transport.requests
    let url = try XCTUnwrap(requests.first?.url)
    XCTAssertEqual(url.path(), "/api/v1/data-lakes")
    let items = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems
    XCTAssertEqual(items?.first { $0.name == "limit" }?.value, "50")
    XCTAssertEqual(items?.first { $0.name == "cursor" }?.value, "c1")
  }

  func testListLakesOmitsAnAbsentCursor() async throws {
    let transport = FakeTransport { _ in (200, Data(#"{"data":[],"next_cursor":null}"#.utf8)) }
    _ = try await client(transport).listLakes(cursor: nil, limit: 25)
    let requests = await transport.requests
    XCTAssertNil(requests.first?.url?.query()?.range(of: "cursor"))
  }

  func testListLakesForbiddenWhenTheFeatureIsOff() async {
    let transport = FakeTransport { _ in (403, Data(#"{"error":"Feature not available"}"#.utf8)) }
    do {
      _ = try await client(transport).listLakes(cursor: nil, limit: 25)
      XCTFail("expected failure")
    } catch {
      XCTAssertEqual(error as? APIError, .forbidden)
    }
  }

  func testAddFileToLakeIsABodylessPost() async throws {
    let transport = FakeTransport { _ in (200, Data("{}".utf8)) }
    try await client(transport).addFileToLake(lakeID: "l1", fileID: "f1")
    let requests = await transport.requests
    let request = try XCTUnwrap(requests.first)
    XCTAssertEqual(request.httpMethod, "POST")
    XCTAssertEqual(request.url?.path(), "/api/v1/data-lakes/l1/files/f1")
    XCTAssertNil(request.httpBody)
  }

  func testAddFileToLakeMapsNotFoundAndPolicyRefusals() async {
    let missing = FakeTransport { _ in (404, Data()) }
    do {
      try await client(missing).addFileToLake(lakeID: "l1", fileID: "f1")
      XCTFail("expected failure")
    } catch {
      XCTAssertEqual(error as? APIError, .notFound)
    }
    let policy = FakeTransport { _ in (400, Data(#"{"error":"chunk size not accepted"}"#.utf8)) }
    do {
      try await client(policy).addFileToLake(lakeID: "l1", fileID: "f1")
      XCTFail("expected failure")
    } catch {
      XCTAssertEqual(error as? CaptureError, .rejected(message: "chunk size not accepted"))
    }
  }

  private func turnsClient(
    turns: @escaping @Sendable (URLRequest) -> (Int, Data) = { _ in (200, TurnFixtures.stream(sessionID: "s1")) }
  ) -> (CaptureClient, FakeTransport) {
    let transport = FakeTransport { request in
      request.url?.path() == "/api/v1/client-config" ? (200, TurnFixtures.config()) : turns(request)
    }
    let tokens = ScriptedTokens([TurnFixtures.jwt(user: "u1")])
    return (CaptureClient(baseURL: base, tokens: tokens, transport: transport), transport)
  }

  func testSessionMessageCarriesFileIDsOnTheTurnsRoute() async throws {
    let (capture, transport) = turnsClient()
    try await capture.sendSessionMessage(sessionID: "s1", message: "look", fileIDs: ["f1", "f2"])
    let requests = await transport.requests
    XCTAssertEqual(requests.map { $0.url?.path() }, ["/api/v1/client-config", "/api/v1/turns"])
    let request = try XCTUnwrap(requests.last)
    XCTAssertEqual(request.httpMethod, "POST")
    let body = try json(request)
    XCTAssertEqual(body["session_id"] as? String, "s1")
    XCTAssertEqual(body["message"] as? String, "look")
    XCTAssertEqual(body["message_file_ids"] as? [String], ["f1", "f2"])
    XCTAssertEqual((body["composer"] as? [String: Any])?["messageOnlyFileIds"] as? [String], ["f1", "f2"])
    XCTAssertTrue(body["organization_id"] is NSNull)
  }

  func testSessionMessageWithoutFilesOmitsBothLists() async throws {
    let (capture, transport) = turnsClient()
    try await capture.sendSessionMessage(sessionID: "s1", message: "hi", fileIDs: [])
    let requests = await transport.requests(to: "/api/v1/turns")
    let body = try json(try XCTUnwrap(requests.first))
    XCTAssertNil(body["message_file_ids"])
    XCTAssertNil((body["composer"] as? [String: Any])?["messageOnlyFileIds"])
  }

  func testTheServersRefusalOfATurnIsARejection() async {
    for status in [400, 422] {
      let (capture, _) = turnsClient { _ in (status, Data(#"{"error":"Model not available"}"#.utf8)) }
      do {
        try await capture.sendSessionMessage(sessionID: "s1", message: "hi", fileIDs: [])
        XCTFail("expected failure")
      } catch {
        XCTAssertEqual(error as? CaptureError, .rejected(message: "Model not available"))
      }
    }
  }

  func testASendTimeRefusalInTheFirstTurnFrameFailsCapture() async {
    let line = #"data: {"type":"turn","quest_id":"q1","session_id":"s1","refusal":{"message":"Not enough credits"}}"#
    let (capture, transport) = turnsClient { _ in TurnFixtures.ok(line) }
    do {
      try await capture.sendSessionMessage(sessionID: "s1", message: "hi", fileIDs: [])
      XCTFail("expected a refusal")
    } catch {
      XCTAssertEqual(error as? CaptureError, .turnRefused(message: "Not enough credits"))
    }
    let posts = await transport.requests(to: "/api/v1/turns")
    XCTAssertEqual(posts.count, 1)
  }

  func testLookingUpASavedRefusalReturnsFailedInsteadOfSent() async throws {
    let transport = FakeTransport { _ in
      TurnFixtures.ok(#"{"data":[{"id":"q1","prompt":"hi","type":"error","reply":"Not enough credits"}]}"#)
    }
    let outcome = try await client(transport).findSentTurn(sessionID: "s1", message: "hi", sentAfter: .distantPast)
    XCTAssertEqual(outcome, .failed(message: "Not enough credits"))
  }

  func testABrokenTurnStreamIsTransient() async {
    let broken = [
      Data(),
      Data(#"data: {"type":"meta","requestId":"r"}"#.utf8),
      Data(#"data: {"type":"error","message":"x"}"#.utf8),
    ]
    for body in broken {
      let (capture, _) = turnsClient { _ in (200, body) }
      do {
        try await capture.sendSessionMessage(sessionID: "s1", message: "hi", fileIDs: [])
        XCTFail("expected failure")
      } catch {
        XCTAssertEqual(error as? APIError, .server(status: 502))
      }
    }
  }

  func testAServerErrorOnTheTurnIsNotRetriedByTheClient() async {
    let (capture, transport) = turnsClient { _ in (503, Data("{}".utf8)) }
    do {
      try await capture.sendSessionMessage(sessionID: "s1", message: "hi", fileIDs: [])
      XCTFail("expected failure")
    } catch {
      XCTAssertEqual(error as? APIError, .server(status: 503))
    }
    let turns = await transport.requests(to: "/api/v1/turns")
    XCTAssertEqual(turns.count, 1)
  }

  func testA401RefreshesOnceThenRetries() async throws {
    let transport = FakeTransport { request in
      request.value(forHTTPHeaderField: "Authorization") == "Bearer token-1" ? (401, Data()) : (200, Data("{}".utf8))
    }
    let tokens = FakeTokens()
    try await client(transport, tokens: tokens).addFileToLake(lakeID: "l1", fileID: "f1")
    let count = await transport.requests.count
    let invalidations = await tokens.invalidations
    XCTAssertEqual(count, 2)
    XCTAssertEqual(invalidations, 1)
  }

  func testASecond401EndsTheSession() async {
    let transport = FakeTransport { _ in (401, Data()) }
    let tokens = FakeTokens()
    do {
      try await client(transport, tokens: tokens).setNotes(fileID: "f", notes: "n")
      XCTFail("expected failure")
    } catch {
      XCTAssertEqual(error as? APIError, .signedOut)
    }
    let rejections = await tokens.rejections
    XCTAssertEqual(rejections, 1)
  }
}
