import XCTest

@testable import B4MKit

/// Fixtures mirror apps/client/pages/api/voice/realtime/sessions.ts and voice/v2/sessions/[id]/{activity,end}.ts.
final class RealtimeCallWireTests: XCTestCase {
  private func client(_ transport: FakeTransport) -> RealtimeCallClient {
    RealtimeCallClient(
      baseURL: URL(string: "https://app.example.test")!, tokens: FakeTokens(), transport: transport)
  }

  private func body(_ request: URLRequest) throws -> [String: String] {
    try JSONDecoder().decode([String: String].self, from: XCTUnwrap(request.httpBody))
  }

  private static let grant = Data(
    #"{"sessionId":"n1","isNewSession":true,"conversationToken":"t","voiceOverride":false,"liveVoiceLabels":[]}"#.utf8)

  func testStartWithoutANotebookLeavesTheKeyOut() async throws {
    let transport = FakeTransport { _ in (200, Self.grant) }
    let grant = try await client(transport).start(sessionID: nil)
    XCTAssertEqual(grant, RealtimeCallGrant(sessionID: "n1", isNewSession: true, conversationToken: "t"))
    let requests = await transport.requests
    let request = try XCTUnwrap(requests.first)
    XCTAssertEqual(request.httpMethod, "POST")
    XCTAssertEqual(request.url?.path(), "/api/voice/realtime/sessions")
    XCTAssertEqual(try body(request), [:])
    XCTAssertTrue(request.value(forHTTPHeaderField: "Authorization")?.hasPrefix("Bearer ") == true)
  }

  func testStartOnANotebookSendsItsID() async throws {
    let transport = FakeTransport { _ in (200, Self.grant) }
    _ = try await client(transport).start(sessionID: "n1")
    let requests = await transport.requests
    XCTAssertEqual(try body(XCTUnwrap(requests.first)), ["sessionId": "n1"])
  }

  func testActivityAndEndPostAnEmptyObjectToTheCallsNotebook() async throws {
    let transport = FakeTransport { _ in (204, Data()) }
    try await client(transport).reportActivity(sessionID: "n1")
    try await client(transport).end(sessionID: "n1")
    let requests = await transport.requests
    XCTAssertEqual(
      requests.map { $0.url?.path() },
      ["/api/voice/v2/sessions/n1/activity", "/api/voice/v2/sessions/n1/end"])
    for request in requests {
      XCTAssertEqual(request.httpMethod, "POST")
      XCTAssertEqual(try body(request), [:])
    }
  }

  func testARefusalCarriesTheServersOwnText() async {
    for status in [403, 409, 422, 502, 503] {
      let transport = FakeTransport { _ in (status, Data(#"{"error":"Not now"}"#.utf8)) }
      do {
        _ = try await client(transport).start(sessionID: nil)
        XCTFail("status \(status) should throw")
      } catch {
        XCTAssertEqual(error as? RealtimeCallAPIError, .rejected(status: status, message: "Not now"))
      }
    }
  }

  func testAGrantWithoutATokenIsMalformed() async {
    let transport = FakeTransport { _ in (200, Data(#"{"sessionId":"n1","isNewSession":true}"#.utf8)) }
    do {
      _ = try await client(transport).start(sessionID: nil)
      XCTFail("should throw")
    } catch {
      XCTAssertEqual(error as? RealtimeCallAPIError, .malformedResponse)
    }
  }
}
