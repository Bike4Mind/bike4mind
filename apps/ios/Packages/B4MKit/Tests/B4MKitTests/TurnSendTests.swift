import XCTest

@testable import B4MKit

private typealias F = TurnFixtures

final class ChatSendWireTests: XCTestCase {
  private func turn(_ files: [String] = []) throws -> [String: Any] {
    let body = try ChatSendWire.turnBody(sessionID: "s1", message: "Hello", model: "m1", fileIDs: files)
    return try XCTUnwrap(JSONSerialization.jsonObject(with: body) as? [String: Any])
  }

  func testTurnBodyShapeWithoutFiles() throws {
    let body = try turn()
    XCTAssertEqual(Set(body.keys), ["session_id", "message", "model", "organization_id", "composer"])
    XCTAssertEqual(body["session_id"] as? String, "s1")
    XCTAssertEqual(body["message"] as? String, "Hello")
    XCTAssertEqual(body["model"] as? String, "m1")
    let composer = try XCTUnwrap(body["composer"] as? [String: Any])
    XCTAssertEqual(Set(composer.keys), ["tools", "enableMementos", "enableAgents", "enableArtifacts"])
    XCTAssertEqual((composer["tools"] as? [Any])?.count, 0)
    XCTAssertEqual(composer["enableMementos"] as? Bool, false)
    XCTAssertEqual(composer["enableAgents"] as? Bool, false)
    XCTAssertEqual(composer["enableArtifacts"] as? Bool, false)
  }

  func testOrganizationIDIsAnExplicitNull() throws {
    let raw = try ChatSendWire.turnBody(sessionID: "s1", message: "Hi", model: "m", fileIDs: [])
    XCTAssertTrue(String(decoding: raw, as: UTF8.self).contains(#""organization_id":null"#))
    XCTAssertTrue(try turn()["organization_id"] is NSNull)
  }

  func testFilesRepeatInBothLists() throws {
    let body = try turn(["a", "b"])
    XCTAssertEqual(body["message_file_ids"] as? [String], ["a", "b"])
    XCTAssertEqual((body["composer"] as? [String: Any])?["messageOnlyFileIds"] as? [String], ["a", "b"])
  }

  func testNoFilesOmitsBothLists() throws {
    let body = try turn()
    XCTAssertNil(body["message_file_ids"])
    XCTAssertNil((body["composer"] as? [String: Any])?["messageOnlyFileIds"])
  }

  func testNeverSendsStreamOrHistoryCount() throws {
    let body = try turn(["a"])
    XCTAssertNil(body["stream"])
    XCTAssertNil(body["history_count"])
  }

  func testSessionBodyUsesTheSameUTCNameForNameAndPlaceholder() throws {
    var calendar = Calendar(identifier: .gregorian)
    calendar.timeZone = TimeZone(identifier: "UTC")!
    let now = calendar.date(from: DateComponents(year: 2026, month: 12, day: 5, hour: 9, minute: 7))!
    let body = try ChatSendWire.sessionBody(now: now)
    let object = try XCTUnwrap(JSONSerialization.jsonObject(with: body) as? [String: Any])
    XCTAssertEqual(object["name"] as? String, "New chat - 2026-12-05 09:07 UTC")
    XCTAssertEqual(object["autoNamePlaceholder"] as? String, "New chat - 2026-12-05 09:07 UTC")
    XCTAssertEqual(object.count, 2)
  }

  func testTurnEventGivesTheReceipt() throws {
    let receipt = try ChatSendWire.receipt(status: 200, body: F.stream(questID: "q9", sessionID: "s9"), sessionID: "x")
    XCTAssertEqual(receipt.questID, "q9")
    XCTAssertEqual(receipt.sessionID, "s9")
    XCTAssertFalse(receipt.isRefused)
  }

  func testTurnEventReturnsARefusalBeforeAnyCompletionFrames() throws {
    let line =
      #"data: {"type":"turn","quest_id":"q9","session_id":"s9","refusal":{"message":"No credits","error_code":"insufficient_credits"}}"#
    let receipt = try ChatSendWire.receipt(status: 200, body: Data(line.utf8), sessionID: "x")
    XCTAssertTrue(ChatSendWire.endsRead(line))
    XCTAssertTrue(receipt.isRefused)
    XCTAssertEqual(receipt.questID, "q9")
    XCTAssertEqual(receipt.sessionID, "s9")
    XCTAssertEqual(receipt.errorCode?.rawValue, "insufficient_credits")
    XCTAssertEqual(receipt.message, "No credits")
  }

  func testStreamWithoutATurnIsTransient() {
    let bodies = [
      "",
      #"data: {"type":"meta","requestId":"r"}"#,
      #"data: {"type":"error","message":"boom"}"#,
      "data: {\"type\":\"error\",\"message\":\"x\"}\ndata: {\"type\":\"turn\",\"quest_id\":\"q\",\"session_id\":\"s\"}",
    ]
    for body in bodies {
      XCTAssertThrowsError(try ChatSendWire.receipt(status: 200, body: Data(body.utf8), sessionID: "s")) { error in
        XCTAssertEqual(error as? APIError, .server(status: 502), body)
      }
    }
  }

  func testErrorStatusesMapToAPIError() {
    for (status, expected) in [
      (429, APIError.rateLimited), (403, .forbidden), (404, .notFound), (500, .server(status: 500)),
    ] {
      XCTAssertThrowsError(try ChatSendWire.receipt(status: status, body: Data(), sessionID: "s")) { error in
        XCTAssertEqual(error as? APIError, expected)
      }
    }
  }

  func testReadStopsAtTurnOrError() {
    XCTAssertTrue(ChatSendWire.endsRead(#"data: {"type":"turn","quest_id":"q","session_id":"s"}"#))
    XCTAssertTrue(ChatSendWire.endsRead(#"data:{"type":"error","message":"x"}"#))
    XCTAssertFalse(ChatSendWire.endsRead(#"data: {"type":"meta","requestId":"r"}"#))
    XCTAssertFalse(ChatSendWire.endsRead(#"data: {"type":"delta","quest_id":"q","slot":0,"text":"x"}"#))
    XCTAssertFalse(ChatSendWire.endsRead("data: [DONE]"))
    XCTAssertFalse(ChatSendWire.endsRead(": keepalive"))
  }
}

final class DefaultChatModelTests: XCTestCase {
  private func model(
    _ config: Data, tokens: ScriptedTokens = ScriptedTokens([F.jwt(user: "u1")]), clock: TestClock = TestClock()
  ) -> (DefaultChatModel, FakeTransport) {
    let transport = FakeTransport { _ in (200, config) }
    let requester = AuthorizedRequester(baseURL: F.base, tokens: tokens, transport: transport)
    return (DefaultChatModel(requester: requester, now: { clock.now }), transport)
  }

  func testUsesTheServerDefault() async throws {
    let (model, transport) = model(
      F.config(default: "d", recommended: ["r"], available: [("d", "text"), ("r", "text")]))
    let id = try await model.modelID()
    XCTAssertEqual(id, "d")
    let requests = await transport.requests
    XCTAssertEqual(requests.first?.url?.path(), "/api/v1/client-config")
  }

  func testAnUnavailableDefaultFallsToTheFirstRecommendedTextModel() async throws {
    let (model, _) = model(
      F.config(
        default: "d", recommended: ["gone", "img", "r1", "r2"],
        available: [("img", "image"), ("r1", "text"), ("r2", "text")]))
    let id = try await model.modelID()
    XCTAssertEqual(id, "r1")
  }

  func testWithoutARecommendedTextModelTakesTheFirstAvailableText() async throws {
    let (model, _) = model(
      F.config(
        default: "d", recommended: ["img"], available: [("img", "image"), ("t1", "text"), ("t2", "text")]))
    let id = try await model.modelID()
    XCTAssertEqual(id, "t1")
  }

  func testNothingUsableKeepsTheDefaultSoTheServerRefuses() async throws {
    let (model, _) = model(F.config(default: "d", recommended: [], available: [("img", "image")]))
    let id = try await model.modelID()
    XCTAssertEqual(id, "d")
  }

  func testARetiredDefaultIsStillSentForTheServerToSwap() async throws {
    let (model, _) = model(F.config(default: "d", available: [("t1", "text")], superseded: ["d"]))
    let id = try await model.modelID()
    XCTAssertEqual(id, "d")
  }

  func testTheFallbackSkipsEmbeddingModels() async throws {
    let (model, _) = model(
      F.config(
        default: "d", available: [("all-minilm", "text"), ("bge-m3", "text"), ("Nomic-Embed", "text"), ("t1", "text")]))
    let id = try await model.modelID()
    XCTAssertEqual(id, "t1")
  }

  func testNonOKAndMalformedAnswersThrow() async {
    let tokens = ScriptedTokens([F.jwt(user: "u1")])
    let transport = FakeTransport { _ in (503, Data()) }
    let requester = AuthorizedRequester(baseURL: F.base, tokens: tokens, transport: transport)
    let model = DefaultChatModel(requester: requester)
    do {
      _ = try await model.modelID()
      XCTFail("expected failure")
    } catch {
      XCTAssertEqual(error as? APIError, .server(status: 503))
    }
    await transport.respond { _ in (200, Data("{}".utf8)) }
    do {
      _ = try await model.modelID()
      XCTFail("expected failure")
    } catch {
      XCTAssertEqual(error as? APIError, .malformedResponse)
    }
  }

  func testCachesForFiveMinutes() async throws {
    let clock = TestClock()
    let (model, transport) = model(F.config(), clock: clock)
    _ = try await model.modelID()
    clock.advance(by: DefaultChatModel.cacheLifetime - 1)
    _ = try await model.modelID()
    var count = await transport.requests.count
    XCTAssertEqual(count, 1)

    clock.advance(by: 2)
    _ = try await model.modelID()
    count = await transport.requests.count
    XCTAssertEqual(count, 2)
  }

  func testIsNotCachedWhenTheTokenNamesNoAccount() async throws {
    let (model, transport) = model(F.config(), tokens: ScriptedTokens(["opaque"]))
    _ = try await model.modelID()
    _ = try await model.modelID()
    let count = await transport.requests.count
    XCTAssertEqual(count, 2)
  }

  func testAnotherAccountNeverReusesTheCache() async throws {
    let tokens = ScriptedTokens([F.jwt(user: "a")])
    let transport = FakeTransport { request in
      let account =
        request.value(forHTTPHeaderField: "Authorization") == "Bearer \(F.jwt(user: "a"))" ? "model-a" : "model-b"
      return (200, F.config(default: account, available: [(account, "text")]))
    }
    let requester = AuthorizedRequester(baseURL: F.base, tokens: tokens, transport: transport)
    let model = DefaultChatModel(requester: requester)

    let first = try await model.modelID()
    await tokens.replace(with: [F.jwt(user: "b")])
    let second = try await model.modelID()
    await tokens.replace(with: [F.jwt(user: "a")])
    let third = try await model.modelID()

    XCTAssertEqual([first, second, third], ["model-a", "model-b", "model-a"])
    let count = await transport.requests.count
    XCTAssertEqual(count, 3)
  }

  func testAnAccountChangeWhileTheFetchIsInFlightIsNotFiledUnderTheOldAccount() async throws {
    let userA = F.jwt(user: "a")
    let userB = F.jwt(user: "b")
    // The lookup reads A; by the time the request is signed the session belongs to B.
    let tokens = SwitchingTokens(first: userA, then: userB)
    let transport = FakeTransport { request in
      let isA = request.value(forHTTPHeaderField: "Authorization") == "Bearer \(userA)"
      let id = isA ? "model-a" : "model-b"
      return (200, F.config(default: id, available: [(id, "text")]))
    }
    let requester = AuthorizedRequester(baseURL: F.base, tokens: tokens, transport: transport)
    let model = DefaultChatModel(requester: requester)

    let served = try await model.modelID()
    XCTAssertEqual(served, "model-b")

    await tokens.replace(with: userA)
    let forA = try await model.modelID()
    XCTAssertEqual(forA, "model-a", "account A never receives the config fetched for B")
  }

  func testInvalidateDropsTheCache() async throws {
    let (model, transport) = model(F.config())
    _ = try await model.modelID()
    await model.invalidate()
    _ = try await model.modelID()
    let count = await transport.requests.count
    XCTAssertEqual(count, 2)
  }
}

/// The first read answers `first`, every later one `then`, until `replace(with:)`.
private actor SwitchingTokens: AccessTokenProviding {
  private var current: String
  private var next: String?

  init(first: String, then: String) {
    current = first
    next = then
  }

  func accessToken() -> String {
    let token = current
    if let next {
      current = next
      self.next = nil
    }
    return token
  }

  func replace(with token: String) {
    current = token
    next = nil
  }

  func invalidateAccessToken(_ token: String) {}
  func sessionRejected() {}
}

final class TurnSenderTests: XCTestCase {
  private static let user = F.jwt(user: "u1")

  private struct Rig {
    let client: APIClient
    let transport: FakeTransport
    let tokens: ScriptedTokens
  }

  private func rig(
    tokens: [String] = [user], config: Data = F.config(),
    sessions: @escaping @Sendable () -> (Int, Data) = { (200, Data(#"{"id":"s-new"}"#.utf8)) },
    turns: @escaping @Sendable (URLRequest) async throws -> (Int, Data) = { _ in (200, F.stream(sessionID: "s1")) },
    delete: @escaping @Sendable () async throws -> (Int, Data) = { (200, Data("{}".utf8)) }
  ) -> Rig {
    let scripted = ScriptedTokens(tokens)
    let transport = FakeTransport { request in
      switch (request.httpMethod, request.url?.path()) {
      case ("GET", "/api/v1/client-config"): return (200, config)
      case ("POST", "/api/v1/sessions"): return sessions()
      case ("POST", "/api/v1/turns"): return try await turns(request)
      case ("DELETE", "/api/sessions/s-new"): return try await delete()
      default: return (404, Data())
      }
    }
    return Rig(
      client: APIClient(baseURL: F.base, tokens: scripted, transport: transport), transport: transport, tokens: scripted
    )
  }

  private func paths(_ rig: Rig) async -> [String] {
    await rig.transport.requests.map { "\($0.httpMethod ?? "") \($0.url?.path() ?? "")" }
  }

  @MainActor
  func testEndingTheAdmittedSessionStopsTheSendAfterNotebookCreation() async throws {
    let store = InMemoryTokenStore()
    try store.setRefreshToken("test-refresh")
    let authTransport = FakeTransport { _ in
      (200, Fixtures.json(["accessToken": Self.user, "refreshToken": "test-refresh"]))
    }
    let auth = AuthController(
      environment: .production, tokenStore: store, transport: authTransport,
      biometricGate: FakeBiometricGate(succeeds: true), preferences: Fixtures.isolatedDefaults())
    auth.restore()
    let transport = FakeTransport { request in
      switch request.url?.path() {
      case "/api/v1/client-config": return (200, F.config())
      case "/api/v1/sessions":
        await auth.sessionRejected()
        return F.ok(#"{"id":"s-new"}"#)
      default: return (404, Data())
      }
    }
    let client = APIClient(baseURL: auth.environment.baseURL, tokens: auth, transport: transport)

    do {
      _ = try await client.sendChatMessage(ChatSendRequest(message: "Hi", target: .newConversation))
      XCTFail("A send must stop when its admitted session ends")
    } catch {
      XCTAssertEqual(error as? APIError, .signedOut)
    }
    let requests = await transport.requests
    XCTAssertEqual(requests.compactMap { $0.url?.path() }, ["/api/v1/client-config", "/api/v1/sessions"])
  }

  func testAnExistingSessionIsOneTurnPostPlusConfigWhenUncached() async throws {
    let rig = rig(turns: { _ in (200, F.stream(questID: "q7", sessionID: "s1")) })

    let receipt = try await rig.client.sendChatMessage(ChatSendRequest(message: "Hi", target: .session("s1")))
    XCTAssertEqual(receipt.questID, "q7")
    XCTAssertEqual(receipt.sessionID, "s1")
    var sent = await paths(rig)
    XCTAssertEqual(sent, ["GET /api/v1/client-config", "POST /api/v1/turns"])

    _ = try await rig.client.sendChatMessage(ChatSendRequest(message: "Again", target: .session("s1")))
    sent = await paths(rig)
    XCTAssertEqual(sent.suffix(1), ["POST /api/v1/turns"], "the model is cached")
    XCTAssertEqual(sent.count, 3)
  }

  func testTheTurnRequestCarriesBearerSSEAcceptAndModel() async throws {
    let rig = rig(config: F.config(default: "picked", available: [("picked", "text")]))
    _ = try await rig.client.sendChatMessage(ChatSendRequest(message: "Hi", target: .session("s1"), fileIDs: ["f1"]))
    let requests = await rig.transport.requests(to: "/api/v1/turns")
    let request = try XCTUnwrap(requests.first)
    XCTAssertEqual(request.value(forHTTPHeaderField: "Authorization"), "Bearer \(Self.user)")
    XCTAssertEqual(request.value(forHTTPHeaderField: "Accept"), "text/event-stream")
    XCTAssertEqual(request.value(forHTTPHeaderField: "Content-Type"), "application/json")
    let body = F.json(request)
    XCTAssertEqual(body["model"] as? String, "picked")
    XCTAssertEqual(body["session_id"] as? String, "s1")
    XCTAssertEqual(body["message_file_ids"] as? [String], ["f1"])
  }

  func testTheModelLookupUsesTheSamePersonalPayerAsTheTurn() async throws {
    let rig = rig(
      config: F.config(
        default: "paid-default", recommended: ["personal-fallback"], available: [("personal-fallback", "text")]))
    _ = try await rig.client.sendChatMessage(ChatSendRequest(message: "Hi", target: .session("s1")))

    let configRequests = await rig.transport.requests(to: "/api/v1/client-config")
    let configURL = try XCTUnwrap(configRequests.first?.url)
    XCTAssertEqual(configURL.query(), "billing_scope=personal")
    let turnRequests = await rig.transport.requests(to: "/api/v1/turns")
    let body = F.json(try XCTUnwrap(turnRequests.first))
    XCTAssertEqual(body["model"] as? String, "personal-fallback")
    XCTAssertTrue(body["organization_id"] is NSNull)
  }

  func testANewConversationCreatesTheSessionThenSendsToIt() async throws {
    let rig = rig(turns: { _ in (200, F.stream(questID: "q1", sessionID: "s-new")) })

    let receipt = try await rig.client.sendChatMessage(ChatSendRequest(message: "Hi", target: .newConversation))

    XCTAssertEqual(receipt.sessionID, "s-new")
    let sent = await paths(rig)
    XCTAssertEqual(sent, ["GET /api/v1/client-config", "POST /api/v1/sessions", "POST /api/v1/turns"])
    let created = await rig.transport.requests(to: "/api/v1/sessions")
    let name = try XCTUnwrap(F.json(try XCTUnwrap(created.first))["name"] as? String)
    XCTAssertTrue(name.hasPrefix("New chat - "))
    XCTAssertTrue(name.hasSuffix(" UTC"))
    let turn = await rig.transport.requests(to: "/api/v1/turns")
    XCTAssertEqual(F.json(try XCTUnwrap(turn.first))["session_id"] as? String, "s-new")
  }

  func testAFailedSessionCreateSendsNoTurn() async {
    let rig = rig(sessions: { (403, Data()) })
    do {
      _ = try await rig.client.sendChatMessage(ChatSendRequest(message: "Hi", target: .newConversation))
      XCTFail("expected forbidden")
    } catch {
      XCTAssertEqual(error as? APIError, .forbidden)
    }
    let turns = await rig.transport.requests(to: "/api/v1/turns")
    XCTAssertTrue(turns.isEmpty)
  }

  func testA4xxAfterTheAppCreatedTheSessionDeletesItAndSurfacesTheOriginalError() async {
    let cases: [(Int, APIError)] = [
      (400, .server(status: 400)), (403, .forbidden), (404, .notFound), (422, .server(status: 422)),
      (426, .upgradeRequired), (429, .rateLimited),
    ]
    for (status, expected) in cases {
      let rig = rig(turns: { _ in (status, Data("{}".utf8)) })
      do {
        _ = try await rig.client.sendChatMessage(ChatSendRequest(message: "Hi", target: .newConversation))
        XCTFail("expected \(expected)")
      } catch {
        XCTAssertEqual(error as? APIError, expected, "status \(status)")
      }
      let sent = await paths(rig)
      XCTAssertEqual(sent.last, "DELETE /api/sessions/s-new", "status \(status)")
    }
  }

  func testAFailedDeleteStillSurfacesTheOriginalError() async {
    let failures: [@Sendable () async throws -> (Int, Data)] = [
      { (500, Data()) }, { throw URLError(.notConnectedToInternet) }, { (403, Data()) },
    ]
    for failure in failures {
      let rig = rig(turns: { _ in (403, Data("{}".utf8)) }, delete: failure)
      do {
        _ = try await rig.client.sendChatMessage(ChatSendRequest(message: "Hi", target: .newConversation))
        XCTFail("expected forbidden")
      } catch {
        XCTAssertEqual(error as? APIError, .forbidden)
      }
      let deletes = await rig.transport.requests.filter { $0.httpMethod == "DELETE" }
      XCTAssertEqual(deletes.count, 1)
    }
  }

  func testServerErrorsOfflineAndBrokenStreamsKeepTheSession() async {
    let outcomes: [(@Sendable (URLRequest) async throws -> (Int, Data), APIError)] = [
      ({ _ in (500, Data("{}".utf8)) }, .server(status: 500)),
      ({ _ in (503, Data("{}".utf8)) }, .server(status: 503)),
      ({ _ in throw URLError(.timedOut) }, .offline),
      ({ _ in (200, Data(#"data: {"type":"meta","requestId":"r"}"#.utf8)) }, .server(status: 502)),
      ({ _ in (200, Data(#"data: {"type":"error","message":"x"}"#.utf8)) }, .server(status: 502)),
      ({ _ in (200, Data()) }, .server(status: 502)),
    ]
    for (turns, expected) in outcomes {
      let rig = rig(turns: turns)
      do {
        _ = try await rig.client.sendChatMessage(ChatSendRequest(message: "Hi", target: .newConversation))
        XCTFail("expected \(expected)")
      } catch {
        XCTAssertEqual(error as? APIError, expected)
        XCTAssertTrue((error as? APIError)?.isRetryable == true)
      }
      let deletes = await rig.transport.requests.filter { $0.httpMethod == "DELETE" }
      XCTAssertTrue(deletes.isEmpty, "\(expected)")
    }
  }

  func testAnExistingSessionIsNeverDeleted() async {
    for status in [400, 403, 404, 429, 500] {
      let rig = rig(turns: { _ in (status, Data("{}".utf8)) })
      _ = try? await rig.client.sendChatMessage(ChatSendRequest(message: "Hi", target: .session("s1")))
      let deletes = await rig.transport.requests.filter { $0.httpMethod == "DELETE" }
      XCTAssertTrue(deletes.isEmpty, "status \(status)")
    }
  }

  func testA400DropsTheCachedModel() async throws {
    let calls = Counter()
    let rig = rig(turns: { _ in
      let status = await calls.next() == 1 ? 400 : 200
      return (status, status == 200 ? F.stream() : Data("{}".utf8))
    })
    _ = try? await rig.client.sendChatMessage(ChatSendRequest(message: "Hi", target: .session("s1")))
    _ = try await rig.client.sendChatMessage(ChatSendRequest(message: "Hi", target: .session("s1")))
    let configs = await rig.transport.requests(to: "/api/v1/client-config")
    XCTAssertEqual(configs.count, 2)
  }

  func testOtherFailuresKeepTheCachedModel() async {
    let rig = rig(turns: { _ in (429, Data("{}".utf8)) })
    _ = try? await rig.client.sendChatMessage(ChatSendRequest(message: "Hi", target: .session("s1")))
    _ = try? await rig.client.sendChatMessage(ChatSendRequest(message: "Hi", target: .session("s1")))
    let configs = await rig.transport.requests(to: "/api/v1/client-config")
    XCTAssertEqual(configs.count, 1)
  }

  func testA401RefreshesOnceAndRetriesTheTurn() async throws {
    let first = F.jwt(user: "u1", salt: "1")
    let second = F.jwt(user: "u1", salt: "2")
    let rig = rig(
      tokens: [first, second],
      turns: { request in
        request.value(forHTTPHeaderField: "Authorization") == "Bearer \(first)" ? (401, Data()) : (200, F.stream())
      })
    let receipt = try await rig.client.sendChatMessage(ChatSendRequest(message: "Hi", target: .session("s1")))
    XCTAssertEqual(receipt.questID, "q1")
    let turns = await rig.transport.requests(to: "/api/v1/turns")
    XCTAssertEqual(
      turns.map { $0.value(forHTTPHeaderField: "Authorization") }, ["Bearer \(first)", "Bearer \(second)"])
  }

  func testASecond401SignsOutAfterOneRefresh() async {
    let rig = rig(tokens: [F.jwt(user: "u1", salt: "1"), F.jwt(user: "u1", salt: "2")], turns: { _ in (401, Data()) })
    do {
      _ = try await rig.client.sendChatMessage(ChatSendRequest(message: "Hi", target: .session("s1")))
      XCTFail("expected signedOut")
    } catch {
      XCTAssertEqual(error as? APIError, .signedOut)
    }
    let turns = await rig.transport.requests(to: "/api/v1/turns")
    let rejections = await rig.tokens.rejections
    XCTAssertEqual(turns.count, 2)
    XCTAssertEqual(rejections, 1)
  }

  func testStatusesMapAsTheyDidOnChat() async {
    let cases: [(Int, APIError)] = [(403, .forbidden), (404, .notFound), (426, .upgradeRequired), (429, .rateLimited)]
    for (status, expected) in cases {
      let rig = rig(turns: { _ in (status, Data("{}".utf8)) })
      do {
        _ = try await rig.client.sendChatMessage(ChatSendRequest(message: "Hi", target: .session("s1")))
        XCTFail("expected \(expected)")
      } catch {
        XCTAssertEqual(error as? APIError, expected)
      }
    }
  }

  func testAFailedConfigFetchSendsNothing() async {
    let rig = rig(config: Data("{}".utf8))
    do {
      _ = try await rig.client.sendChatMessage(ChatSendRequest(message: "Hi", target: .newConversation))
      XCTFail("expected malformedResponse")
    } catch {
      XCTAssertEqual(error as? APIError, .malformedResponse)
    }
    let sent = await paths(rig)
    XCTAssertEqual(sent, ["GET /api/v1/client-config"])
  }
}

private actor Counter {
  private var count = 0
  func next() -> Int {
    count += 1
    return count
  }
}
