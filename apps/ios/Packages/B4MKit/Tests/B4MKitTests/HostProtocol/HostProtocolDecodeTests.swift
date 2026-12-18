import Foundation
import XCTest

@testable import B4MKit

/// Decodes the synthetic host messages in `HostProtocolFixtures` (the shared fixture file also feeds the Kotlin generator target)
/// into the generated types, and checks that what the phone sends encodes to the shape the host expects.
private struct FixtureKindError: Error { let expected: String }

final class HostProtocolDecodeTests: XCTestCase {
  private func message(_ json: String) throws -> HostMessage {
    try HostMessage.decode(Data(json.utf8))
  }

  private func result<Result: Decodable>(_ json: String, as type: Result.Type) throws -> Result {
    guard case .success(_, let value) = try message(json) else {
      throw FixtureKindError(expected: "a success response")
    }
    return try HostPayload.decode(Result.self, method: "test", from: value)
  }

  private func notification(_ json: String) throws -> HostNotificationEvent {
    guard case .notification(let method, let params) = try message(json) else {
      throw FixtureKindError(expected: "a notification")
    }
    return try HostNotificationEvent.decode(method: method, params: params)
  }

  // MARK: Responses

  func testInitializeResponseDecodes() throws {
    let identity = try result(HostProtocolFixtures.hostInitializeResponse, as: HostIdentity.self)
    XCTAssertEqual(identity.hostId, "host-test-1")
    XCTAssertEqual(identity.protocol, HostProtocolVersion(major: 1, minor: 6))
    XCTAssertEqual(identity.capabilities, ["queue", "clientRequests", "turnCursor"])
    XCTAssertEqual(identity.account?.displayName, "Test User")
    XCTAssertNil(identity.account?.email)
  }

  func testOlderHostAdvertisingFewerCapabilitiesDecodes() throws {
    let identity = try result(HostProtocolFixtures.hostInitializeOlderHostResponse, as: HostIdentity.self)
    XCTAssertEqual(identity.protocol.minor, 3)
    XCTAssertEqual(identity.capabilities, ["queue"])
    XCTAssertNil(identity.account)
    XCTAssertFalse(identity.capabilities.contains(HostMethods.clientFocus.requirement?.capability ?? ""))
  }

  func testMethodRequirementsComeFromTheSchema() {
    XCTAssertNil(HostMethods.sessionGet.requirement)
    XCTAssertEqual(
      HostMethods.clientFocus.requirement,
      HostMethodRequirement(capability: HostCapability.clientRequests, sinceMinor: 6))
  }

  func testSessionListKeepsFieldsTheSchemaDoesNotList() throws {
    let list = try result(HostProtocolFixtures.sessionListResponse, as: HostSessionListResult.self)
    XCTAssertEqual(list.sessions.map(\.id), ["session-1", "session-2"])
    XCTAssertEqual(list.sessions[0].additionalFields["title"], .string("Fix the build"))
    XCTAssertEqual(list.sessions[0].additionalFields["pinned"], .bool(true))
    XCTAssertEqual(list.sessions[0].additionalFields["folder"]?["path"], .string("/work/app"))
    XCTAssertTrue(list.sessions[1].additionalFields.isEmpty)
    XCTAssertNil(list.sessions[0].additionalFields["id"])
  }

  func testOpenPayloadRoundTripsUnchanged() throws {
    guard case .success(_, let original) = try message(HostProtocolFixtures.sessionListResponse) else {
      return XCTFail("not a success response")
    }
    let list = try HostPayload.decode(HostSessionListResult.self, method: "test", from: original)
    XCTAssertEqual(try HostPayload.encode(list), original)
  }

  func testSessionPageDecodesBothCursorStates() throws {
    let first = try result(HostProtocolFixtures.sessionPageResponse, as: HostSessionPageResult.self)
    XCTAssertEqual(first.nextCursor, "cursor-2")
    XCTAssertEqual(first.related.map(\.id), ["session-2"])
    XCTAssertEqual(first.total, 2)
    let last = try result(HostProtocolFixtures.sessionPageLastResponse, as: HostSessionPageResult.self)
    XCTAssertNil(last.nextCursor)
    XCTAssertTrue(last.related.isEmpty)
  }

  func testSessionGetDecodesCursorAndNotices() throws {
    let get = try result(HostProtocolFixtures.sessionGetResponse, as: HostSessionGetResult.self)
    XCTAssertEqual(get.session?.id, "session-1")
    XCTAssertEqual(get.cursor, HostEventCursor(epoch: "epoch-a", seq: 42))
    let notices = try XCTUnwrap(get.notices)
    XCTAssertEqual(notices[0].kind, .contextSize)
    XCTAssertEqual(notices[1].kind, HostSessionNoticeKind(rawValue: "future-kind"))
    XCTAssertNotEqual(notices[1].kind, .contextSize)
  }

  func testSessionGetForAMissingSession() throws {
    let get = try result(HostProtocolFixtures.sessionGetMissingResponse, as: HostSessionGetResult.self)
    XCTAssertNil(get.session)
    XCTAssertNil(get.notices)
    XCTAssertEqual(get.cursor.seq, 42)
  }

  func testRemainingResponsesDecode() throws {
    XCTAssertEqual(
      try result(HostProtocolFixtures.hostAuthStatusResponse, as: HostAccountState.self).account?.userId,
      "user-test-1")
    XCTAssertEqual(
      try result(HostProtocolFixtures.sessionSubscribeResponse, as: HostSessionSubscribeResult.self).cursor.epoch,
      "epoch-a")
    let created = try result(HostProtocolFixtures.sessionCreateResponse, as: HostOkResult.self)
    XCTAssertTrue(created.ok)
    XCTAssertEqual(created.additionalFields["sessionId"], .string("session-9"))
    let statuses = try result(HostProtocolFixtures.sessionStatusesResponse, as: HostSessionStatusesResult.self)
    XCTAssertEqual(statuses.statuses.map(\.status), ["running", "idle"])
    XCTAssertEqual(statuses.statuses[0].additionalFields["pendingApprovals"], .number(1))
    XCTAssertNoThrow(try result(HostProtocolFixtures.emptyResponse, as: HostEmptyParams.self))
    XCTAssertEqual(
      try result(HostProtocolFixtures.taskDecisionListResponse, as: HostTaskDecisionList.self).decisions[0].sessionId,
      "session-1")
    let queue = try result(HostProtocolFixtures.queueListResponse, as: HostQueueListResult.self)
    XCTAssertEqual(queue.queued[0].id, "queued-1")
    XCTAssertEqual(queue.queued[0].sessionId, "session-1")
    let folders = try result(HostProtocolFixtures.projectRecentResponse, as: HostProjectRecentResult.self)
    XCTAssertEqual(folders.folders.map(\.name), ["app", "site"])
    let defaults = try result(HostProtocolFixtures.draftDefaultsResponse, as: HostDraftDefaultsResult.self).defaults
    XCTAssertEqual(defaults.model, "test-model")
    XCTAssertEqual(defaults.approvalMode, "ask")
    XCTAssertEqual(defaults.additionalFields["effort"], .string("high"))
  }

  // MARK: Failures

  func testFailuresDecodeWithTheirCodes() throws {
    guard case .failure(let id, let error) = try message(HostProtocolFixtures.snapshotRequiredFailure) else {
      return XCTFail("not a failure")
    }
    XCTAssertEqual(id, .number(15))
    XCTAssertEqual(error.code, HostErrorCode.snapshotRequired)
    XCTAssertEqual(error.data?["sessionId"], .string("session-1"))
    guard case .failure(_, let unavailable) = try message(HostProtocolFixtures.capabilityUnavailableFailure) else {
      return XCTFail("not a failure")
    }
    XCTAssertEqual(unavailable.code, HostErrorCode.capabilityUnavailable)
    XCTAssertNil(unavailable.data)
  }

  func testFailureForAnUnreadableRequestHasNoID() throws {
    guard case .failure(let id, let error) = try message(HostProtocolFixtures.unreadableRequestFailure) else {
      return XCTFail("not a failure")
    }
    XCTAssertNil(id)
    XCTAssertEqual(error.code, HostErrorCode.invalidRequest)
  }

  func testAWrongJSONRPCVersionIsRejected() {
    XCTAssertThrowsError(try message(HostProtocolFixtures.wrongVersionMessage))
  }

  func testMessagesThatAreNeitherRequestNorResponseAreRejected() {
    XCTAssertThrowsError(try message(#"{"jsonrpc":"2.0","id":1}"#))
    XCTAssertThrowsError(try message(#"{"jsonrpc":"2.0","id":1,"result":{},"error":{"code":1,"message":"x"}}"#))
    XCTAssertThrowsError(try message(#"{"jsonrpc":"2.0","id":{},"method":"host/info"}"#))
    XCTAssertThrowsError(try message("[]"))
  }

  func testEnvelopeEdgeCases() throws {
    // A failure must carry its id key (null when unreadable).
    XCTAssertThrowsError(try message(#"{"jsonrpc":"2.0","error":{"code":-32600,"message":"x"}}"#))
    // Integral numbers written with a fraction part are still integers; real fractions are not.
    XCTAssertEqual(try message(#"{"jsonrpc":"2.0","id":1.0,"result":1}"#), .success(id: .number(1), result: 1))
    XCTAssertThrowsError(try message(#"{"jsonrpc":"2.0","id":1.5,"result":1}"#))
    guard
      case .failure(_, let error) = try message(#"{"jsonrpc":"2.0","id":1,"error":{"code":-32600.0,"message":"x"}}"#)
    else { return XCTFail("not a failure") }
    XCTAssertEqual(error.code, -32600)
    // A null params reads as absent.
    XCTAssertEqual(
      try message(#"{"jsonrpc":"2.0","method":"a/b","params":null}"#), .notification(method: "a/b", params: nil))
  }

  func testAResultOfNullIsStillASuccess() throws {
    XCTAssertEqual(try message(#"{"jsonrpc":"2.0","id":2,"result":null}"#), .success(id: .number(2), result: .null))
  }

  // MARK: Notifications

  func testSessionEventDecodes() throws {
    guard case .sessionEvent(let params) = try notification(HostProtocolFixtures.sessionEventNotification) else {
      return XCTFail("wrong event")
    }
    XCTAssertEqual(params.sessionId, "session-1")
    XCTAssertEqual(params.seq, 43)
    XCTAssertEqual(params.epoch, "epoch-a")
    XCTAssertEqual(params.event.type, "assistant-delta")
    XCTAssertEqual(params.event.additionalFields["text"], .string("Hello"))
  }

  func testEveryOtherNotificationDecodesToItsCase() throws {
    guard
      case .sessionStatusChanged(let status) = try notification(HostProtocolFixtures.sessionStatusChangedNotification)
    else { return XCTFail("wrong event") }
    XCTAssertEqual(status.event.status, "awaiting-approval")
    XCTAssertEqual(status.event.additionalFields["approval"]?["summary"], .string("pnpm test"))

    guard
      case .sessionSummaryChanged(let summary) = try notification(
        HostProtocolFixtures.sessionSummaryChangedNotification)
    else { return XCTFail("wrong event") }
    XCTAssertEqual(summary.summary.id, "session-1")

    guard case .sessionQueueChanged(let queue) = try notification(HostProtocolFixtures.sessionQueueChangedNotification)
    else { return XCTFail("wrong event") }
    XCTAssertEqual(queue.event.sessionId, "session-1")
    XCTAssertEqual(queue.event.queued.count, 1)

    guard
      case .sessionTaskDecisionsChanged(let decisions) = try notification(
        HostProtocolFixtures.sessionTaskDecisionsChangedNotification)
    else { return XCTFail("wrong event") }
    XCTAssertTrue(decisions.decisions.isEmpty)

    guard case .hostStateChanged(let state) = try notification(HostProtocolFixtures.hostStateChangedNotification)
    else { return XCTFail("wrong event") }
    XCTAssertNil(state.account)

    guard
      case .sessionResyncRequired(let resync) = try notification(HostProtocolFixtures.sessionResyncRequiredNotification)
    else { return XCTFail("wrong event") }
    XCTAssertEqual(resync.sessionId, "session-1")
  }

  func testANotificationFromANewerHostIsKeptNotDropped() throws {
    guard case .unknown(let method, let params) = try notification(HostProtocolFixtures.laterNotification) else {
      return XCTFail("expected an unknown notification")
    }
    XCTAssertEqual(method, "later/thing")
    XCTAssertEqual(params?["anything"], .array([1, 2, 3]))
  }

  func testAKnownNotificationWithoutParamsFails() {
    XCTAssertThrowsError(try HostNotificationEvent.decode(method: "session/event", params: nil)) { error in
      XCTAssertEqual(error as? HostPayloadError, .missingPayload(method: "session/event"))
    }
  }

  func testAKnownNotificationWithAWrongShapeFails() {
    XCTAssertThrowsError(try HostNotificationEvent.decode(method: "session/event", params: ["sessionId": 7])) { error in
      guard case .malformedPayload(let method, _) = error as? HostPayloadError else {
        return XCTFail("expected malformedPayload, got \(error)")
      }
      XCTAssertEqual(method, "session/event")
    }
  }

  // MARK: Requests the host sends

  func testAHostIssuedRequestKeepsItsPrefixedID() throws {
    guard case .request(let id, let method, _) = try message(HostProtocolFixtures.hostIssuedRequest) else {
      return XCTFail("not a request")
    }
    XCTAssertEqual(id, .string("h:7"))
    XCTAssertTrue(id.isHostIssued)
    XCTAssertFalse(HostRequestID.number(7).isHostIssued)
    XCTAssertEqual(method, "client/screen.list")
  }

  // MARK: Requests the phone sends

  private func assertEncodes<Params: Encodable>(
    _ params: Params, method: String, id: Int, to fixture: String, file: StaticString = #filePath, line: UInt = #line
  ) throws {
    let ours = HostMessage.request(id: .number(id), method: method, params: try HostPayload.encode(params))
    XCTAssertEqual(ours, try message(fixture), file: file, line: line)
  }

  func testApprovalAnswerEncodesWithItsTag() throws {
    let params = HostRequestRespondParams.approval(
      HostApprovalResponse(
        requestId: "request-1", answer: HostApprovalAnswer(decision: "approve", additionalFields: ["note": "ok"])))
    try assertEncodes(
      params, method: HostMethods.requestRespond.name, id: 5, to: HostProtocolFixtures.requestRespondApprovalRequest)
  }

  func testTaskDecisionAnswerEncodesWithItsTag() throws {
    let params = HostRequestRespondParams.taskDecision(
      HostTaskDecisionResponse(
        sessionId: "session-1", decisionId: "decision-1",
        answer: HostTaskDecisionAnswer(status: "answered", additionalFields: ["choice": "plan-b"])))
    try assertEncodes(
      params, method: HostMethods.requestRespond.name, id: 6,
      to: HostProtocolFixtures.requestRespondTaskDecisionRequest)
  }

  func testRespondParamsDecodeByTheirTag() throws {
    guard case .request(_, _, let params?) = try message(HostProtocolFixtures.requestRespondApprovalRequest) else {
      return XCTFail("not a request")
    }
    let decoded = try HostPayload.decode(HostRequestRespondParams.self, method: "request/respond", from: params)
    guard case .approval(let approval) = decoded else { return XCTFail("wrong branch") }
    XCTAssertEqual(approval.requestId, "request-1")
    XCTAssertThrowsError(
      try HostPayload.decode(HostRequestRespondParams.self, method: "request/respond", from: ["kind": "later-kind"]))
  }

  func testOpenAndClosedRequestsEncode() throws {
    try assertEncodes(
      HostSessionCreateParams(additionalFields: ["path": "/work/app", "model": "test-model"]),
      method: HostMethods.sessionCreate.name, id: 3, to: HostProtocolFixtures.sessionCreateRequest)
    try assertEncodes(
      HostTurnSendParams(sessionId: "session-1", text: "Run the tests", additionalFields: ["queue": true]),
      method: HostMethods.turnSend.name, id: 4, to: HostProtocolFixtures.turnSendRequest)
    try assertEncodes(
      HostSessionSubscribeParams(sessionId: "session-1", after: HostEventCursor(epoch: "epoch-a", seq: 42)),
      method: HostMethods.sessionSubscribe.name, id: 7, to: HostProtocolFixtures.sessionSubscribeRequest)
    try assertEncodes(
      HostSessionPageParams(limit: 50, cursor: "cursor-2", query: "build"),
      method: HostMethods.sessionPage.name, id: 8, to: HostProtocolFixtures.sessionPageRequest)
  }

  func testAnOptionalFieldThatIsNotSetIsOmitted() throws {
    let encoded = try HostPayload.encode(HostSessionPageParams(limit: 10))
    XCTAssertEqual(encoded, ["limit": 10])
  }

  func testEncodedMessageCarriesJSONRPCVersion() throws {
    let data = try HostMessage.request(id: .number(1), method: "host/info", params: nil).encoded()
    let tree = try JSONDecoder().decode(JSONValue.self, from: data)
    XCTAssertEqual(tree, ["jsonrpc": "2.0", "id": 1, "method": "host/info"])
  }
}
