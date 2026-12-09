import Foundation
import XCTest

@testable import B4MKit

final class HostRequestTableTests: XCTestCase {
  /// Collects what a table hands to its transport, in order.
  private final class Wire: @unchecked Sendable {
    private let sent = Locked<[HostMessage]>([])
    var messages: [HostMessage] { sent.current }
    func write(_ message: HostMessage) { sent.mutate { $0.append(message) } }
  }

  /// Waits until `count` requests are on the wire, so a test answers only after `send` registered its request.
  private func waitForRequests(_ wire: Wire, _ count: Int) async throws {
    for _ in 0..<500 where wire.messages.count < count {
      try await Task.sleep(for: .milliseconds(2))
    }
    XCTAssertGreaterThanOrEqual(wire.messages.count, count)
  }

  func testAResponseSettlesItsRequestByID() async throws {
    let table = HostRequestTable()
    let wire = Wire()
    async let result = table.send(method: "host/info", write: wire.write)
    try await waitForRequests(wire, 1)
    guard case .request(let id, let method, _) = wire.messages[0] else { return XCTFail("not a request") }
    XCTAssertEqual(id, .number(1))
    XCTAssertEqual(method, "host/info")
    let matched = await table.receive(.success(id: id, result: ["ok": true]))
    XCTAssertTrue(matched)
    let value = try await result
    XCTAssertEqual(value, ["ok": true])
    let pending = await table.pendingCount
    XCTAssertEqual(pending, 0)
  }

  func testTheCallOrderIsTheWireOrder() async throws {
    let table = HostRequestTable()
    let wire = Wire()
    let first = Task { try await table.send(method: "first", write: wire.write) }
    try await waitForRequests(wire, 1)
    let second = Task { try await table.send(method: "second", write: wire.write) }
    try await waitForRequests(wire, 2)
    let methods = wire.messages.compactMap { message -> String? in
      if case .request(_, let method, _) = message { return method }
      return nil
    }
    XCTAssertEqual(methods, ["first", "second"])
    let ids = wire.messages.compactMap { message -> HostRequestID? in
      if case .request(let id, _, _) = message { return id }
      return nil
    }
    XCTAssertEqual(ids, [.number(1), .number(2)])
    await table.failAll()
    _ = try? await first.value
    _ = try? await second.value
  }

  func testAFailureResponseThrowsTheHostError() async throws {
    let table = HostRequestTable()
    let wire = Wire()
    let call = Task { try await table.send(method: "session/get", write: wire.write) }
    try await waitForRequests(wire, 1)
    await table.receive(
      .failure(id: .number(1), error: HostError(code: HostErrorCode.sessionNotFound, message: "gone")))
    do {
      _ = try await call.value
      XCTFail("expected a failure")
    } catch let error as HostRequestError {
      XCTAssertEqual(error, .host(HostError(code: HostErrorCode.sessionNotFound, message: "gone")))
    }
  }

  func testARequestThatIsNotAnsweredTimesOutAndALateAnswerIsIgnored() async throws {
    let table = HostRequestTable()
    let wire = Wire()
    do {
      _ = try await table.send(method: "slow", timeout: .milliseconds(30), write: wire.write)
      XCTFail("expected a timeout")
    } catch let error as HostRequestError {
      XCTAssertEqual(error, .timedOut(method: "slow"))
    }
    let pending = await table.pendingCount
    XCTAssertEqual(pending, 0)
    let late = await table.receive(.success(id: .number(1), result: .null))
    XCTAssertFalse(late)
  }

  func testACloseFailsEveryWaitingRequest() async throws {
    let table = HostRequestTable()
    let wire = Wire()
    let one = Task { try await table.send(method: "a", write: wire.write) }
    let two = Task { try await table.send(method: "b", write: wire.write) }
    try await waitForRequests(wire, 2)
    await table.failAll()
    for (task, method) in [(one, "a"), (two, "b")] {
      do {
        _ = try await task.value
        XCTFail("expected a failure")
      } catch let error as HostRequestError {
        XCTAssertEqual(error, .closed(method: method))
      }
    }
    let pending = await table.pendingCount
    XCTAssertEqual(pending, 0)
  }

  func testAFailedWriteFailsOnlyThatRequestAndLeavesNothingBehind() async throws {
    struct WriteFailed: Error, Equatable {}
    let table = HostRequestTable()
    do {
      _ = try await table.send(method: "x", write: { _ in throw WriteFailed() })
      XCTFail("expected the write error")
    } catch {
      XCTAssertEqual(error as? WriteFailed, WriteFailed())
    }
    let pending = await table.pendingCount
    XCTAssertEqual(pending, 0)
  }

  func testCancellingTheCallerReleasesTheEntry() async throws {
    let table = HostRequestTable()
    let wire = Wire()
    let call = Task { try await table.send(method: "x", write: wire.write) }
    try await waitForRequests(wire, 1)
    call.cancel()
    do {
      _ = try await call.value
      XCTFail("expected cancellation")
    } catch {
      XCTAssertTrue(error is CancellationError)
    }
    let pending = await table.pendingCount
    XCTAssertEqual(pending, 0)
  }

  func testACallerAlreadyCancelledNeverReachesTheWire() async throws {
    let table = HostRequestTable()
    let wire = Wire()
    let call = Task {
      withUnsafeCurrentTask { $0?.cancel() }
      return try await table.send(method: "x", write: wire.write)
    }
    do {
      _ = try await call.value
      XCTFail("expected cancellation")
    } catch {
      XCTAssertTrue(error is CancellationError)
    }
    let pending = await table.pendingCount
    XCTAssertEqual(pending, 0)
    XCTAssertEqual(wire.messages.count, 0)
  }

  func testResponsesToIDsThisTableNeverIssuedAndNonResponsesAreIgnored() async {
    let table = HostRequestTable()
    let unknown = await table.receive(.success(id: .string("h:1"), result: .null))
    XCTAssertFalse(unknown)
    let noID = await table.receive(.failure(id: nil, error: HostError(code: -32600, message: "bad")))
    XCTAssertFalse(noID)
    let notification = await table.receive(.notification(method: "later/thing", params: nil))
    XCTAssertFalse(notification)
  }

  func testATypedCallEncodesParamsAndDecodesTheResult() async throws {
    let table = HostRequestTable()
    let wire = Wire()
    let call = Task {
      try await table.call(HostMethods.sessionGet, HostSessionGetParams(sessionId: "session-1"), write: wire.write)
    }
    try await waitForRequests(wire, 1)
    guard case .request(let id, let method, let params) = wire.messages[0] else { return XCTFail("not a request") }
    XCTAssertEqual(method, "session/get")
    XCTAssertEqual(params, ["sessionId": "session-1"])
    guard case .success(_, let result) = try HostMessage.decode(Data(HostProtocolFixtures.sessionGetResponse.utf8))
    else {
      return XCTFail("fixture is not a success")
    }
    await table.receive(.success(id: id, result: result))
    let get = try await call.value
    XCTAssertEqual(get.cursor.seq, 42)
  }

  func testASendAfterTheConnectionClosedFailsFast() async throws {
    let table = HostRequestTable()
    await table.failAll()
    let wire = Wire()
    do {
      _ = try await table.send(method: "x", write: wire.write)
      XCTFail("expected the table to be closed")
    } catch let error as HostRequestError {
      XCTAssertEqual(error, .closed(method: "x"))
    }
    XCTAssertTrue(wire.messages.isEmpty)
    let pending = await table.pendingCount
    XCTAssertEqual(pending, 0)
  }
}
