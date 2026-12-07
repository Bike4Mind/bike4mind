import Foundation
import XCTest
import os

@testable import B4MKit

private func waitOffActor(_ semaphore: DispatchSemaphore, seconds: Double = 3) async -> DispatchTimeoutResult {
  await withCheckedContinuation { continuation in
    DispatchQueue.global().async {
      continuation.resume(returning: semaphore.wait(timeout: .now() + seconds))
    }
  }
}

private enum ReadProbeError: Error { case gateTimedOut }

private struct ReadGate: Sendable {
  let reached = DispatchSemaphore(value: 0)
  let release = DispatchSemaphore(value: 0)
  let failAfterRead: Bool
}

/// The one-shot result gate is AFTER releasing the real identity lock, so a replacement may sign in.
private struct ReadProbeStore: SharedSessionStorage {
  let contents = InMemoryTokenStore()
  let lockURL: URL
  let nextGate = OSAllocatedUnfairLock<ReadGate?>(initialState: nil)
  let nextAttempt = OSAllocatedUnfairLock<DispatchSemaphore?>(initialState: nil)

  func refreshToken() throws -> String? { try contents.refreshToken() }
  func setRefreshToken(_ value: String?) throws { try contents.setRefreshToken(value) }
  func pendingRevocations() throws -> [PendingRevocation] { try contents.pendingRevocations() }
  func setPendingRevocations(_ values: [PendingRevocation]) throws { try contents.setPendingRevocations(values) }
  func sharedSessionRecord() throws -> Data? { try contents.sharedSessionRecord() }
  func setSharedSessionRecord(_ value: Data?) throws { try contents.setSharedSessionRecord(value) }

  func withSharedSessionLock<Result>(_ operation: () throws -> Result) throws -> Result {
    let attempt = nextAttempt.withLock { value in
      let result = value
      value = nil
      return result
    }
    let gate = nextGate.withLock { value in
      let result = value
      value = nil
      return result
    }
    attempt?.signal()
    let result = try SharedSessionFileLock(url: lockURL).withLock(operation)
    if let gate {
      gate.reached.signal()
      guard gate.release.wait(timeout: .now() + 5) == .success else { throw ReadProbeError.gateTimedOut }
      if gate.failAfterRead { throw SharedSessionError.changed }
    }
    return result
  }
}

@MainActor
final class CachedSharedSessionAccessTests: XCTestCase {
  private let clock = Date(timeIntervalSince1970: 1_800_000_000)

  private struct TokenHeader: Encodable {
    let alg = "HS256"
    let typ = "JWT"
  }

  private struct TokenClaims: Encodable {
    let id: String
    let exp: Int
  }

  private func token(_ userID: String) -> String {
    let encoder = JSONEncoder()
    encoder.outputFormatting = .sortedKeys
    let header = Base64URL.encode(try! encoder.encode(TokenHeader()))
    let payload = Base64URL.encode(
      try! encoder.encode(
        TokenClaims(id: userID, exp: Int(clock.addingTimeInterval(3_600).timeIntervalSince1970))))
    return "\(header).\(payload).signature"
  }

  private func transport() -> FakeTransport {
    let a = token("account-a")
    let b = token("account-b")
    return FakeTransport { request in
      guard request.url?.path == "/api/oauth/token" else { return (500, Data()) }
      let code = Fixtures.jsonBody(of: request)["code"] as? String
      return (
        200,
        Fixtures.json(["access_token": code == "account-b" ? b : a, "refresh_token": "refresh-\(code ?? "missing")"])
      )
    }
  }

  private func controller(_ store: some TokenStore, transport: FakeTransport) -> AuthController {
    let now = clock
    return AuthController(
      environment: .production, tokenStore: store, sessionEndCleanup: { _ in }, transport: transport,
      preferences: Fixtures.isolatedDefaults(), now: { now })
  }

  private func signIn(_ auth: AuthController, as userID: String = "account-a") async throws {
    try await auth.signIn(using: FakeWebAuthenticator(.approve(code: userID)))
  }

  private func assertSignedOut(
    _ request: Task<String, any Error>, file: StaticString = #filePath, line: UInt = #line
  ) async {
    do {
      _ = try await request.value
      XCTFail("Old read returned a bearer", file: file, line: line)
    } catch {
      XCTAssertEqual(error as? AuthError, .signedOut, file: file, line: line)
    }
  }

  func testCachedAccessYieldsMainActorWhileAnotherFileHandleHoldsTheIdentityLock() async throws {
    let directory = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: directory) }
    let store = ReadProbeStore(lockURL: directory.appending(path: "session.lock"))
    let transport = transport()
    let auth = controller(store, transport: transport)
    auth.restore()
    try await signIn(auth)
    let expectedToken = token("account-a")
    let entered = DispatchSemaphore(value: 0)
    let release = DispatchSemaphore(value: 0)
    defer { release.signal() }
    let lockURL = store.lockURL
    let holder = Task.detached {
      try SharedSessionFileLock(url: lockURL).withLock {
        entered.signal()
        return release.wait(timeout: .now() + 5)
      }
    }
    let acquired = await waitOffActor(entered)
    XCTAssertEqual(acquired, .success)
    let attempted = DispatchSemaphore(value: 0)
    let heartbeat = DispatchSemaphore(value: 0)
    store.nextAttempt.withLock { $0 = attempted }
    // This watchdog releases the lock even for the blocking mutant; its timeout remains an assertion.
    let watchdog = Task.detached {
      await withCheckedContinuation { continuation in
        DispatchQueue.global().async {
          let didAttempt = attempted.wait(timeout: .now() + 3)
          Task { @MainActor in heartbeat.signal() }
          let stayedResponsive = heartbeat.wait(timeout: .now() + 1)
          release.signal()
          continuation.resume(returning: (didAttempt, stayedResponsive))
        }
      }
    }
    let access = Task { try await auth.accessToken() }
    let (didAttempt, stayedResponsive) = await watchdog.value
    let holderReleased = try await holder.value
    let actualToken = try await access.value
    XCTAssertEqual(didAttempt, .success)
    XCTAssertEqual(stayedResponsive, .success)
    XCTAssertEqual(holderReleased, .success)
    XCTAssertEqual(actualToken, expectedToken)
    let requests = await transport.requests
    XCTAssertEqual(requests.count, 1, "Warm cached access must not refresh a bearer")
  }

  func testCachedAccessStillRejectsAReplacedSharedIncarnation() async throws {
    for replacementUserID in ["account-b", "account-a"] {
      let store = InMemoryTokenStore()
      let transport = transport()
      let auth = controller(store, transport: transport)
      auth.restore()
      try await signIn(auth)
      let peer = try XCTUnwrap(
        SharedSessionCoordinator(tokenStore: store, baseURL: ServerEnvironment.production.baseURL))
      let previous = try XCTUnwrap(peer.restore())
      let replacement = try peer.establish(token: "peer-refresh", userID: replacementUserID, replacing: previous)
      await assertSignedOut(Task { try await auth.accessToken() })
      XCTAssertEqual(try peer.current(incarnation: replacement.record.incarnation), replacement)
      XCTAssertEqual(try store.refreshToken(), "peer-refresh")
    }
  }

  func testSuccessfulOldReadCannotReturnOrRefreshAfterLocalReplacement() async throws {
    try await checkLocalReplacement(failAfterRead: false)
  }

  func testOldReadErrorCannotEndLocalReplacement() async throws {
    try await checkLocalReplacement(failAfterRead: true)
  }

  private func checkLocalReplacement(failAfterRead: Bool) async throws {
    let directory = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: directory) }
    let store = ReadProbeStore(lockURL: directory.appending(path: "session.lock"))
    let transport = transport()
    let auth = controller(store, transport: transport)
    auth.restore()
    try await signIn(auth)
    let gate = ReadGate(failAfterRead: failAfterRead)
    defer { gate.release.signal() }
    store.nextGate.withLock { $0 = gate }
    let access = Task { try await auth.accessToken() }
    let reached = await waitOffActor(gate.reached)
    XCTAssertEqual(reached, .success)
    try await signIn(auth, as: "account-b")
    let replacement = try auth.captureAdmission().identity
    gate.release.signal()
    await assertSignedOut(access)
    XCTAssertEqual(auth.state, .signedIn)
    XCTAssertEqual(try auth.captureAdmission().identity, replacement)
    let bearer = try await auth.accessToken()
    XCTAssertEqual(bearer, token("account-b"))
    let requests = await transport.requests
    XCTAssertEqual(requests.count, 2)
  }

  func testInvalidRecordShowsRecoverableNoticeWithoutClearingUnknownTerminationOrOtherData() async throws {
    let store = InMemoryTokenStore(refreshToken: "retained-refresh")
    let raw = Data(#"{"pendingTermination":"unreadable-but-must-not-be-forgotten"}"#.utf8)
    try store.setSharedSessionRecord(raw)
    let pending = PendingRevocation(
      baseURL: ServerEnvironment.production.baseURL, refreshToken: "pending", createdAt: clock)
    try store.setPendingRevocations([pending])
    let cleanups = OSAllocatedUnfairLock(initialState: 0)
    let transport = transport()
    let auth = AuthController(
      environment: .production, tokenStore: store, sessionEndCleanup: { _ in cleanups.withLock { $0 += 1 } },
      transport: transport)
    auth.restore()
    XCTAssertEqual(auth.state, .restoring)
    XCTAssertEqual(auth.restoreIssue, .invalidRecord)
    auth.restore()  // The same raw input has the same safe, explicit failure; no automatic reset.
    do {
      try await signIn(auth)
      XCTFail("Unreadable session admitted a new account")
    } catch {
      guard case SharedSessionError.unavailable = error else {
        return XCTFail("Expected the existing establishment barrier, got \(error)")
      }
    }
    let signedOut = await auth.signOut()
    XCTAssertFalse(signedOut)
    XCTAssertEqual(try store.sharedSessionRecord(), raw)
    XCTAssertEqual(try store.refreshToken(), "retained-refresh")
    XCTAssertEqual(try store.pendingRevocations(), [pending])
    XCTAssertNil(auth.completedTermination)
    XCTAssertEqual(cleanups.withLock { $0 }, 0)
    let requests = await transport.requests
    XCTAssertTrue(requests.isEmpty)
  }

  func testWrongServerRetryPreservesRecordUntilItsOriginalServerRestoresIt() throws {
    let store = InMemoryTokenStore()
    let original = try XCTUnwrap(
      SharedSessionCoordinator(tokenStore: store, baseURL: ServerEnvironment.production.baseURL))
    let snapshot = try original.establish(token: "retained", userID: "account-a", replacing: nil)
    let raw = try store.sharedSessionRecord()
    let other = AuthController(environment: .custom(URL(string: "https://other.example.test")!), tokenStore: store)
    other.restore()
    other.restore()
    XCTAssertEqual(other.state, .restoring)
    XCTAssertEqual(other.restoreIssue, .differentServer)
    XCTAssertEqual(try store.sharedSessionRecord(), raw)
    XCTAssertEqual(try original.current(incarnation: snapshot.record.incarnation), snapshot)
    let restored = controller(store, transport: transport())
    restored.restore()
    XCTAssertEqual(restored.state, .signedIn)
    XCTAssertNil(restored.restoreIssue)
  }
}
