import XCTest

@testable import B4MKit

@MainActor
final class RealtimeCallModelTests: XCTestCase {
  private let api = FakeCallAPI()
  private let transport = FakeCallTransport()
  private let store = InMemoryCallStore()
  private let clock = ManualSleeper()

  private func makeModel() -> RealtimeCallModel {
    RealtimeCallModel(api: api, transport: transport, store: store, sleep: { [clock] in try await clock.sleep($0) })
  }

  private func connectedModel() async -> RealtimeCallModel {
    let model = makeModel()
    await model.start()
    XCTAssertEqual(model.phase, .connected)
    await until { await self.clock.waiting == [RealtimeCallModel.activityInterval, RealtimeCallModel.maximumDuration] }
    return model
  }

  private func until(
    file: StaticString = #filePath, line: UInt = #line, _ condition: @MainActor () async -> Bool
  ) async {
    let deadline = Date().addingTimeInterval(3)
    while Date() < deadline {
      if await condition() { return }
      try? await Task.sleep(for: .milliseconds(5))
    }
    XCTFail("Condition not met within 3s", file: file, line: line)
  }

  // MARK: - Start

  func testStartConnectsWithTheServersTokenAndRecordsTheCallAsOpen() async {
    let model = await connectedModel()
    XCTAssertEqual(transport.connectedTokens, ["token-1"])
    XCTAssertEqual(store.load(), RealtimeCallRecord(sessionID: "notebook-1", mayBeOpen: true))
    XCTAssertNotNil(model.connectTime)
    XCTAssertNil(model.endReason)
    XCTAssertFalse(model.logText.contains("token-1"))
  }

  func testASecondCallReusesTheNotebook() async {
    let model = await connectedModel()
    await model.end()
    await model.start()
    let calls = await api.calls
    XCTAssertEqual(
      calls.filter { $0 != .activity("notebook-1") },
      [.start(nil), .end("notebook-1"), .start("notebook-1")])
  }

  func testAKnownNotebookIsRecordedAsOpenBeforeTheRequestGoesOut() async {
    store.save(RealtimeCallRecord(sessionID: "notebook-1"))
    await api.holdStart()
    let model = makeModel()
    let starting = Task { await model.start() }
    await until { await self.api.calls == [.start("notebook-1")] }
    XCTAssertTrue(store.load().mayBeOpen)
    await api.releaseStart()
    await starting.value
  }

  func testARefusedStartEndsNothingBecauseNothingWasOpened() async {
    store.save(RealtimeCallRecord(sessionID: "notebook-1"))
    await api.failStart(.rejected(status: 409, message: "Another voice call started"))
    let model = makeModel()
    await model.start()
    XCTAssertEqual(model.phase, .idle)
    XCTAssertEqual(model.endReason, .failedToStart("Another voice call started (HTTP 409)"))
    XCTAssertEqual(store.load(), RealtimeCallRecord(sessionID: "notebook-1"))
    let calls = await api.calls
    XCTAssertEqual(calls, [.start("notebook-1")])
  }

  func testAStartWhoseAnswerWasLostIsEnded() async {
    store.save(RealtimeCallRecord(sessionID: "notebook-1"))
    await api.failStart(.offline)
    let model = makeModel()
    await model.start()
    let calls = await api.calls
    XCTAssertEqual(calls, [.start("notebook-1"), .end("notebook-1")])
    XCTAssertEqual(model.phase, .idle)
    XCTAssertFalse(store.load().mayBeOpen)
  }

  func testADeletedNotebookIsReplaced() async {
    store.save(RealtimeCallRecord(sessionID: "gone"))
    await api.failStart(.rejected(status: 404, message: "Session not found"))
    let model = makeModel()
    await model.start()
    XCTAssertEqual(model.phase, .connected)
    let starts = await api.calls.filter { $0 != .activity("notebook-1") }
    XCTAssertEqual(starts, [.start("gone"), .start(nil)])
    XCTAssertEqual(store.load().sessionID, "notebook-1")
  }

  func testAFailedConnectEndsTheCallOnTheServer() async {
    transport.connectError = FakeCallTransport.Failure()
    let model = makeModel()
    await model.start()
    XCTAssertEqual(model.phase, .idle)
    guard case .failedToConnect = model.endReason else { return XCTFail("got \(String(describing: model.endReason))") }
    let calls = await api.calls
    XCTAssertEqual(calls, [.start(nil), .end("notebook-1")])
    XCTAssertEqual(store.load(), RealtimeCallRecord(sessionID: "notebook-1"))
  }

  // MARK: - End

  func testEndingWhileTheServerIsStillOpeningTheCallEndsItAndNeverConnects() async {
    await api.holdStart()
    let model = makeModel()
    let starting = Task { await model.start() }
    await until { await self.api.calls == [.start(nil)] }
    let ending = Task { await model.end() }
    await until { model.phase == .ending }
    await api.releaseStart()
    await ending.value
    await starting.value
    let calls = await api.calls
    XCTAssertEqual(calls, [.start(nil), .end("notebook-1")])
    XCTAssertEqual(transport.connectedTokens, [])
    XCTAssertEqual(model.phase, .idle)
  }

  func testEndingWhileConnectingCancelsTheConnection() async {
    transport.holdsConnect = true
    let model = makeModel()
    let starting = Task { await model.start() }
    await until { model.phase == .connecting && self.transport.isConnecting }
    await model.end()
    await starting.value
    XCTAssertEqual(model.phase, .idle)
    XCTAssertEqual(model.endReason, .hungUp)
    let calls = await api.calls
    XCTAssertEqual(calls, [.start(nil), .end("notebook-1")])
  }

  func testTheNextStartWaitsForTheEnd() async {
    let model = await connectedModel()
    await api.holdEnd()
    let ending = Task { await model.end() }
    await until { await self.api.calls.last == .end("notebook-1") }
    await model.start()
    var starts = await api.calls.filter { if case .start = $0 { true } else { false } }
    XCTAssertEqual(starts.count, 1, "a start during an end is ignored")
    await api.releaseEnd()
    await ending.value
    await model.start()
    starts = await api.calls.filter { if case .start = $0 { true } else { false } }
    XCTAssertEqual(starts.count, 2)
  }

  func testEndingTwiceSettlesOnce() async {
    let model = await connectedModel()
    async let first: Void = model.end()
    async let second: Void = model.end()
    _ = await (first, second)
    let ends = await api.calls.filter { $0 == .end("notebook-1") }
    XCTAssertEqual(ends.count, 1)
    XCTAssertEqual(transport.disconnectCount, 1)
  }

  func testTheAgentHangingUpEndsTheCallWithItsReason() async {
    let model = await connectedModel()
    transport.emit(.disconnected(.agentEnded(detail: "ROOM_DELETED")))
    await until { model.phase == .idle }
    XCTAssertEqual(model.endReason, .agentEnded(detail: "ROOM_DELETED"))
    XCTAssertFalse(store.load().mayBeOpen)
  }

  func testADropEndsTheCall() async {
    let model = await connectedModel()
    transport.emit(.disconnected(.dropped(detail: "network")))
    await until { model.phase == .idle }
    XCTAssertEqual(model.endReason, .dropped(detail: "network"))
    XCTAssertFalse(store.load().mayBeOpen)
  }

  // MARK: - Beats and the time limit

  func testActivityIsReportedOnConnectAndEveryInterval() async {
    let model = await connectedModel()
    var beats = await api.calls.filter { $0 == .activity("notebook-1") }
    XCTAssertEqual(beats.count, 1)
    await clock.fire(RealtimeCallModel.activityInterval)
    await until { await self.api.calls.filter { $0 == .activity("notebook-1") }.count == 2 }

    await model.end()
    let isStopped = await clock.waiting.isEmpty
    XCTAssertTrue(isStopped)
    beats = await api.calls.filter { $0 == .activity("notebook-1") }
    XCTAssertEqual(beats.count, 2)
  }

  func testAFailedBeatDoesNotStopTheNextOne() async {
    await api.failActivity(.offline)
    let model = await connectedModel()
    await clock.fire(RealtimeCallModel.activityInterval)
    await until { await self.api.calls.filter { $0 == .activity("notebook-1") }.count == 2 }
    XCTAssertEqual(model.phase, .connected)
  }

  func testTheCallEndsAtTheTimeLimit() async {
    XCTAssertEqual(RealtimeCallModel.maximumDuration, .seconds(300))
    let model = await connectedModel()
    await clock.fire(RealtimeCallModel.maximumDuration)
    await until { model.phase == .idle }
    XCTAssertEqual(model.endReason, .timeLimit)
    XCTAssertEqual(transport.disconnectCount, 1)
    let last = await api.calls.last
    XCTAssertEqual(last, .end("notebook-1"))
    XCTAssertFalse(store.load().mayBeOpen)
  }

  // MARK: - Leftover calls

  func testALeftoverCallIsEndedWhenTheScreenOpens() async {
    store.save(RealtimeCallRecord(sessionID: "old", mayBeOpen: true))
    let model = makeModel()
    await model.endLeftoverCall()
    let calls = await api.calls
    XCTAssertEqual(calls, [.end("old")])
    XCTAssertEqual(store.load(), RealtimeCallRecord(sessionID: "old"))
    XCTAssertEqual(model.phase, .idle)
  }

  func testNothingIsEndedWhenNothingWasLeftOpen() async {
    store.save(RealtimeCallRecord(sessionID: "old"))
    await makeModel().endLeftoverCall()
    let calls = await api.calls
    XCTAssertEqual(calls, [])
  }

  func testALeftoverThatCannotBeEndedIsKeptAndBlocksTheNextStart() async {
    store.save(RealtimeCallRecord(sessionID: "old", mayBeOpen: true))
    await api.failEnd(.offline)
    let model = makeModel()
    await model.endLeftoverCall()
    XCTAssertTrue(store.load().mayBeOpen)

    await api.failEnd(.offline, times: 2)
    await model.start()
    guard case .failedToStart = model.endReason else { return XCTFail("got \(String(describing: model.endReason))") }
    XCTAssertTrue(store.load().mayBeOpen)
    let starts = await api.calls.filter { if case .start = $0 { true } else { false } }
    XCTAssertEqual(starts, [])
  }

  func testALeftoverOnADeletedNotebookIsForgotten() async {
    store.save(RealtimeCallRecord(sessionID: "old", mayBeOpen: true))
    await api.failEnd(.rejected(status: 404, message: nil))
    await makeModel().endLeftoverCall()
    XCTAssertEqual(store.load(), RealtimeCallRecord())
  }

  // MARK: - Controls and measurements

  func testMuteReachesTheTransportAndResetsWithTheNextCall() async {
    let model = await connectedModel()
    await model.setMuted(true)
    XCTAssertTrue(model.isMuted)
    XCTAssertEqual(transport.muteRequests, [true])
    await model.end()
    await model.start()
    XCTAssertFalse(model.isMuted)
  }

  func testTurnDelaysGiveAMedianAndGreetingsDoNotCount() async {
    let model = await connectedModel()
    XCTAssertNil(model.medianTurnDelay)
    transport.emit(.agentAudioStarted(delay: nil))
    for delay in [0.9, 0.5, 2.0] { transport.emit(.agentAudioStarted(delay: delay)) }
    await until { model.turnDelays.count == 3 }
    XCTAssertEqual(model.medianTurnDelay, 0.9)
    transport.emit(.agentAudioStarted(delay: 0.7))
    await until { model.turnDelays.count == 4 }
    XCTAssertEqual(try XCTUnwrap(model.medianTurnDelay), 0.8, accuracy: 0.0001)
  }

  func testTheStoreKeepsAccountsApart() throws {
    let defaults = try XCTUnwrap(UserDefaults(suiteName: "RealtimeCallModelTests"))
    defer { defaults.removePersistentDomain(forName: "RealtimeCallModelTests") }
    let server = URL(string: "https://app.example.test")!
    let mine = UserDefaultsRealtimeCallStore(account: VoiceAccount(userID: "a", baseURL: server), defaults: defaults)
    let theirs = UserDefaultsRealtimeCallStore(account: VoiceAccount(userID: "b", baseURL: server), defaults: defaults)
    mine.save(RealtimeCallRecord(sessionID: "notebook-1", mayBeOpen: true))
    XCTAssertEqual(mine.load(), RealtimeCallRecord(sessionID: "notebook-1", mayBeOpen: true))
    XCTAssertEqual(theirs.load(), RealtimeCallRecord())
  }
}

// MARK: - Doubles

private actor FakeCallAPI: RealtimeCallAPI {
  enum Call: Equatable { case start(String?), activity(String), end(String) }

  private(set) var calls: [Call] = []
  private var startFailures: [RealtimeCallAPIError] = []
  private var activityFailures: [RealtimeCallAPIError] = []
  private var endFailures: [RealtimeCallAPIError] = []
  private var startGate: CheckedContinuation<Void, Never>?
  private var endGate: CheckedContinuation<Void, Never>?
  private var holdsStart = false
  private var holdsEnd = false

  func failStart(_ error: RealtimeCallAPIError) { startFailures.append(error) }
  func failActivity(_ error: RealtimeCallAPIError) { activityFailures.append(error) }
  func failEnd(_ error: RealtimeCallAPIError, times: Int = 1) {
    endFailures += Array(repeating: error, count: times)
  }
  func holdStart() { holdsStart = true }
  func holdEnd() { holdsEnd = true }
  func releaseStart() {
    holdsStart = false
    startGate?.resume()
    startGate = nil
  }
  func releaseEnd() {
    holdsEnd = false
    endGate?.resume()
    endGate = nil
  }

  func start(sessionID: String?) async throws -> RealtimeCallGrant {
    calls.append(.start(sessionID))
    if holdsStart { await withCheckedContinuation { startGate = $0 } }
    if !startFailures.isEmpty { throw startFailures.removeFirst() }
    return RealtimeCallGrant(
      sessionID: sessionID ?? "notebook-1", isNewSession: sessionID == nil, conversationToken: "token-1")
  }

  func reportActivity(sessionID: String) throws {
    calls.append(.activity(sessionID))
    if !activityFailures.isEmpty { throw activityFailures.removeFirst() }
  }

  func end(sessionID: String) async throws {
    calls.append(.end(sessionID))
    if holdsEnd { await withCheckedContinuation { endGate = $0 } }
    // A real request is cancelled with its task; ending must not run in one that gets cancelled.
    try Task.checkCancellation()
    if !endFailures.isEmpty { throw endFailures.removeFirst() }
  }
}

@MainActor
private final class FakeCallTransport: RealtimeCallTransport {
  struct Failure: Error {}

  var connectError: (any Error)?
  var holdsConnect = false
  private(set) var connectedTokens: [String] = []
  private(set) var muteRequests: [Bool] = []
  private(set) var disconnectCount = 0
  private var pending: CheckedContinuation<Void, any Error>?
  private var onEvent: (@Sendable (RealtimeCallEvent) -> Void)?

  var isConnecting: Bool { pending != nil }

  func connect(
    token: String, options: RealtimeCallOptions, onEvent: @escaping @Sendable (RealtimeCallEvent) -> Void
  ) async throws -> String {
    self.onEvent = onEvent
    if holdsConnect { try await withCheckedThrowingContinuation { pending = $0 } }
    if let connectError { throw connectError }
    connectedTokens.append(token)
    return "fake"
  }

  func setMicrophoneMuted(_ muted: Bool) async throws { muteRequests.append(muted) }

  func disconnect() async {
    disconnectCount += 1
    pending?.resume(throwing: CancellationError())
    pending = nil
  }

  func emit(_ event: RealtimeCallEvent) { onEvent?(event) }
}

private final class InMemoryCallStore: RealtimeCallStore, @unchecked Sendable {
  private let lock = NSLock()
  private var record = RealtimeCallRecord()

  func load() -> RealtimeCallRecord { lock.withLock { record } }
  func save(_ record: RealtimeCallRecord) { lock.withLock { self.record = record } }
}

/// Sleeps until the test fires the duration or the sleeping task is cancelled.
private actor ManualSleeper {
  private var sleepers: [UUID: (duration: Duration, continuation: CheckedContinuation<Void, any Error>)] = [:]

  var waiting: [Duration] { sleepers.values.map(\.duration).sorted() }

  func sleep(_ duration: Duration) async throws {
    let id = UUID()
    try await withTaskCancellationHandler {
      try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, any Error>) in
        guard !Task.isCancelled else {
          continuation.resume(throwing: CancellationError())
          return
        }
        sleepers[id] = (duration: duration, continuation: continuation)
      }
    } onCancel: {
      Task { await self.cancel(id) }
    }
  }

  func fire(_ duration: Duration) {
    for (id, sleeper) in sleepers where sleeper.duration == duration {
      sleepers[id] = nil
      sleeper.continuation.resume()
    }
  }

  private func cancel(_ id: UUID) {
    sleepers.removeValue(forKey: id)?.continuation.resume(throwing: CancellationError())
  }
}
