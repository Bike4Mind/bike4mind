import XCTest

@testable import B4MKit

private final class Box<Value: Sendable>: @unchecked Sendable {
  private let lock = NSLock()
  private var stored: Value
  init(_ value: Value) { stored = value }
  var value: Value { lock.withLock { stored } }
  func set(_ value: Value) { lock.withLock { stored = value } }
}

/// Serves a scripted answer and, unless `finishes`, keeps the response open like a turn that is still running.
private final class StreamStub: URLProtocol, @unchecked Sendable {
  struct Plan: Sendable {
    var status = 200
    var chunks: [String] = []
    var finishes = false
    var failure: URLError.Code?
  }

  static let plan = Box(Plan())
  static let stopped = Box(false)

  static func reset(_ plan: Plan) {
    self.plan.set(plan)
    stopped.set(false)
  }

  override class func canInit(with request: URLRequest) -> Bool { true }
  override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

  override func startLoading() {
    let plan = Self.plan.value
    let response = HTTPURLResponse(url: request.url!, statusCode: plan.status, httpVersion: nil, headerFields: nil)!
    client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
    for chunk in plan.chunks { client?.urlProtocol(self, didLoad: Data(chunk.utf8)) }
    if let failure = plan.failure {
      client?.urlProtocol(self, didFailWithError: URLError(failure))
    } else if plan.finishes {
      client?.urlProtocolDidFinishLoading(self)
    }
  }

  override func stopLoading() { Self.stopped.set(true) }
}

private struct TimedOut: Error, CustomStringConvertible {
  let description = "the transport waited for the stream to close"
}

final class URLSessionTransportStreamTests: XCTestCase {
  private static let url = URL(string: "https://app.example.test/api/v1/turns")!
  private let turnLine = #"data: {"type":"turn","quest_id":"q1","session_id":"s1"}"#

  private func transport(
    account: AccountDeletionSignal = AccountDeletionSignal(), upgrade: ClientUpgradeSignal = ClientUpgradeSignal()
  ) -> URLSessionTransport {
    let configuration = URLSessionConfiguration.ephemeral
    configuration.protocolClasses = [StreamStub.self]
    return URLSessionTransport(
      session: URLSession(configuration: configuration), accountSignal: account, upgradeSignal: upgrade)
  }

  private static func stopAtTurn(_ transport: URLSessionTransport) async throws -> (Data, HTTPURLResponse) {
    try await transport.send(URLRequest(url: url)) { $0.contains(#""type":"turn""#) }
  }

  private func withinFiveSeconds<T: Sendable>(_ work: @escaping @Sendable () async throws -> T) async throws -> T {
    try await withThrowingTaskGroup(of: T.self) { group in
      group.addTask { try await work() }
      group.addTask {
        try await Task.sleep(for: .seconds(5))
        throw TimedOut()
      }
      defer { group.cancelAll() }
      return try await group.next()!
    }
  }

  func testReturnsOnTheTurnLineWhileTheResponseIsStillOpen() async throws {
    // URLSession's AsyncBytes holds back a stubbed (URLProtocol) response until about 16 KB has arrived or the
    // load ends; real sockets deliver each chunk at once. SSE comment lines pad the first chunk past that.
    let padding = String(repeating: ": pad\n", count: 4_000)
    StreamStub.reset(
      .init(chunks: ["data: {\"type\":\"meta\",\"requestId\":\"r\"}\n\n" + padding + turnLine + "\n\ndata: more\n\n"]))
    let transport = transport()

    let (body, response) = try await withinFiveSeconds { try await Self.stopAtTurn(transport) }

    XCTAssertEqual(response.statusCode, 200)
    let text = String(decoding: body, as: UTF8.self)
    XCTAssertTrue(text.hasSuffix(turnLine), "the body ends at the first matching line")
    XCTAssertFalse(text.contains("data: more"))
    for _ in 0..<200 where !StreamStub.stopped.value { try await Task.sleep(for: .milliseconds(10)) }
    XCTAssertTrue(StreamStub.stopped.value, "the request is cancelled once the turn is read")
  }

  func testLinesSplitAcrossChunksAreRejoined() async throws {
    StreamStub.reset(
      .init(
        chunks: [
          "data: {\"type\":\"me", "ta\"}\n\nda", "ta: {\"type\":\"turn\",\"quest_id\":\"q1\",\"session_id\":\"s1\"}\n",
        ],
        finishes: true))

    let (body, _) = try await Self.stopAtTurn(transport())

    XCTAssertEqual(String(decoding: body, as: UTF8.self), "data: {\"type\":\"meta\"}\n" + turnLine)
    let receipt = try ChatSendWire.receipt(status: 200, body: body, sessionID: "x")
    XCTAssertEqual(receipt.questID, "q1")
  }

  func testAStreamThatClosesWithoutAMatchReturnsEverythingItSent() async throws {
    StreamStub.reset(.init(chunks: ["data: {\"type\":\"meta\",\"requestId\":\"r\"}\n\n"], finishes: true))

    let (body, _) = try await Self.stopAtTurn(transport())

    XCTAssertEqual(String(decoding: body, as: UTF8.self), #"data: {"type":"meta","requestId":"r"}"#)
  }

  func testAReadFailureSurfacesAsAURLError() async {
    StreamStub.reset(
      .init(chunks: ["data: {\"type\":\"meta\",\"requestId\":\"r\"}\n\n"], failure: .networkConnectionLost))
    do {
      _ = try await Self.stopAtTurn(transport())
      XCTFail("expected a failure")
    } catch {
      XCTAssertEqual((error as? URLError)?.code, .networkConnectionLost)
    }
  }

  func testAFailedStatusIsReadWholeAndRaisesTheAccountDeletionNotice() async throws {
    StreamStub.reset(
      .init(
        status: 403, chunks: [#"{"code":"ACCOUNT_DELETION_PENDING","#, #""scheduledFor":"2026-12-30T00:00:00.000Z"}"#],
        finishes: true))
    let signal = AccountDeletionSignal()
    let received = Box<[AccountDeletionNotice]>([])
    signal.observe { notice in received.set(received.value + [notice]) }

    let (body, response) = try await Self.stopAtTurn(transport(account: signal))

    XCTAssertEqual(response.statusCode, 403)
    XCTAssertTrue(String(decoding: body, as: UTF8.self).hasSuffix(#"00.000Z"}"#))
    XCTAssertEqual(received.value.count, 1)
  }

  func testAn426RaisesTheUpgradeNotice() async throws {
    StreamStub.reset(
      .init(
        status: 426,
        chunks: [#"{"error":"old","errorCode":"upgrade_required","client_name":"b4m-ios","minimum_version":"3.2.0"}"#],
        finishes: true))
    let signal = ClientUpgradeSignal()
    let received = Box<ClientUpgradeNotice?>(nil)
    signal.observe { received.set($0) }

    let (_, response) = try await Self.stopAtTurn(transport(upgrade: signal))

    XCTAssertEqual(response.statusCode, 426)
    XCTAssertEqual(received.value, ClientUpgradeNotice(minimumVersion: "3.2.0"))
  }
}
