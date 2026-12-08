import Foundation
import XCTest
import os

@testable import B4MKit

private enum RecoveryFixtureError: Error { case injected }

/// Real independent file handles, persisted journal/source and actual capture-directory rename.
/// Keychain-specific raw-copy protection needs an additional hosted Security.framework test.
private struct RecoveryFileStore: SharedSessionRecoveryStorage {
  enum Fault: Sendable, Equatable, CaseIterable {
    case beforeJournal, afterJournal, beforeArchive, afterArchive, afterFirstClear, afterAllClears, beforeCompletion
  }

  let root: URL
  let fault = OSAllocatedUnfairLock<Fault?>(initialState: nil)

  private var sourceURL: URL { root.appending(path: "source.json") }
  private var journalURL: URL { root.appending(path: "current.json") }

  func withSharedSessionLock<Result>(_ operation: () throws -> Result) throws -> Result {
    try SharedSessionFileLock(url: root.appending(path: "AuthSession.lock")).withLock(operation)
  }

  func failOnce(_ point: Fault) throws {
    let shouldFail = fault.withLock { current in
      guard current == point else { return false }
      current = nil
      return true
    }
    if shouldFail { throw RecoveryFixtureError.injected }
  }

  private func load(_ url: URL) throws -> Data? {
    do { return try Data(contentsOf: url) } catch CocoaError.fileReadNoSuchFile { return nil }
  }

  func sessionRecoverySource() throws -> SharedSessionRecoverySource {
    guard let data = try load(sourceURL) else {
      return fixtureRecoverySource(refreshTokens: [nil, nil], sessionRecords: [nil, nil])
    }
    return try JSONDecoder().decode(SharedSessionRecoverySource.self, from: data)
  }

  func writeSource(_ source: SharedSessionRecoverySource) throws {
    try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
    try JSONEncoder().encode(source).write(to: sourceURL, options: .atomic)
  }

  func refreshToken() throws -> String? {
    try sessionRecoverySource().refreshTokens.first.map { String(decoding: $0.value, as: UTF8.self) }
  }

  func setRefreshToken(_ token: String?) throws {
    let current = try sessionRecoverySource()
    try writeSource(
      fixtureRecoverySource(
        refreshTokens: token.map { [Data($0.utf8), nil] } ?? [nil, nil],
        sessionRecords: fixtureValues(current.sessionRecords)))
  }

  func sharedSessionRecord() throws -> Data? {
    try sessionRecoverySource().sessionRecords.first?.value
  }

  func setSharedSessionRecord(_ data: Data?) throws {
    let current = try sessionRecoverySource()
    try writeSource(
      fixtureRecoverySource(refreshTokens: fixtureValues(current.refreshTokens), sessionRecords: [data, nil]))
  }

  func pendingRevocations() throws -> [PendingRevocation] {
    guard let data = try load(root.appending(path: "revocations.json")) else { return [] }
    return try JSONDecoder().decode([PendingRevocation].self, from: data)
  }

  func setPendingRevocations(_ values: [PendingRevocation]) throws {
    try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
    try JSONEncoder().encode(values).write(to: root.appending(path: "revocations.json"), options: .atomic)
  }

  func sessionRecoveryJournal() throws -> SharedSessionRecoveryJournal? {
    try load(journalURL).map { try JSONDecoder().decode(SharedSessionRecoveryJournal.self, from: $0) }
  }

  func saveSessionRecoveryJournal(_ journal: SharedSessionRecoveryJournal) throws {
    if journal.phase == .prepared { try failOnce(.beforeJournal) } else { try failOnce(.beforeCompletion) }
    let bytes = try JSONEncoder().encode(journal)
    try bytes.write(to: root.appending(path: "archive-\(journal.id).json"), options: .atomic)
    try bytes.write(to: journalURL, options: .atomic)
    if journal.phase == .prepared { try failOnce(.afterJournal) }
  }

  func archiveCaptureForSessionRecovery(id: UUID) throws {
    try failOnce(.beforeArchive)
    try FileUploadJobStore(directory: root).archiveForSessionRecovery(id: id)
    try failOnce(.afterArchive)
  }

  func clearSessionRecoverySource(_ expected: SharedSessionRecoverySource) throws {
    let current = try sessionRecoverySource()
    guard expected.permitsPartialClear(current) else { throw SharedSessionError.changed }
    try writeSource(
      fixtureRecoverySource(
        refreshTokens: [nil, fixtureValues(current.refreshTokens)[1]],
        sessionRecords: fixtureValues(current.sessionRecords)))
    try failOnce(.afterFirstClear)
    try writeSource(fixtureRecoverySource(refreshTokens: [nil, nil], sessionRecords: [nil, nil]))
    try failOnce(.afterAllClears)
  }
}

final class SharedSessionRecoveryTests: XCTestCase {
  private let baseURL = URL(string: "https://capture.example.test")!

  private var unreadable: SharedSessionRecoverySource {
    fixtureRecoverySource(
      refreshTokens: [Data([0xff, 1, 2]), Data("private-original".utf8)],
      sessionRecords: [Data(#"{"pendingTermination":"unknown"}"#.utf8), Data([0xfe, 3, 4])])
  }

  private func directory() -> URL {
    FileManager.default.temporaryDirectory.appending(path: "recovery-\(UUID())")
  }

  private func coordinator(_ store: RecoveryFileStore) throws -> SharedSessionCoordinator {
    try XCTUnwrap(SharedSessionCoordinator(tokenStore: store, baseURL: baseURL))
  }

  private func captureBytes(_ store: RecoveryFileStore) throws -> (UploadJob, Data) {
    let jobs = FileUploadJobStore(directory: store.root)
    let job = UploadJob(
      destination: .session(id: "old-session", name: "Old"),
      payload: .file(name: "photo.bin", mimeType: "image/jpeg", byteCount: 3), note: "old note", now: Date())
    let payload = Data([4, 5, 6])
    _ = try jobs.writePayload(payload, jobID: job.id, fileName: "photo.bin")
    try jobs.save(job)
    return (job, payload)
  }

  func testExplicitRecoveryPreservesEveryRawCopyAndCaptureButDoesNotAdoptIt() throws {
    let root = directory()
    defer { try? FileManager.default.removeItem(at: root) }
    let store = RecoveryFileStore(root: root)
    try store.writeSource(unreadable)
    let (job, payload) = try captureBytes(store)
    let pending = PendingRevocation(baseURL: baseURL, refreshToken: "pending", createdAt: Date())
    try store.setPendingRevocations([pending])
    let session = try coordinator(store)
    let consent = try session.recoveryConsent()
    XCTAssertThrowsError(try session.restore())
    XCTAssertEqual(try store.sessionRecoverySource(), unreadable)
    try session.recoverPreservingData(consent)
    let journal = try XCTUnwrap(store.sessionRecoveryJournal())
    XCTAssertEqual(journal.phase, .completed)
    XCTAssertEqual(journal.source, unreadable)
    XCTAssertEqual(try store.pendingRevocations(), [pending])
    let archived = root.appending(path: "SessionRecovery/\(journal.id.uuidString)/Capture")
    XCTAssertEqual(try Data(contentsOf: archived.appending(path: "payloads/\(job.id.uuidString)/photo.bin")), payload)
    XCTAssertTrue(try FileUploadJobStore(directory: root).loadAll().isEmpty)
    XCTAssertNil(try session.restore())
    let next = try session.establish(token: "new", userID: "new-user", replacing: nil)
    XCTAssertEqual(try session.admission(incarnation: next.record.incarnation).identity.userID, "new-user")
    XCTAssertEqual(try store.sessionRecoveryJournal()?.source, unreadable)
  }

  func testEveryInterruptedStepResumesFromAnIndependentHandleWithoutLosingOriginals() throws {
    for fault in RecoveryFileStore.Fault.allCases {
      let root = directory()
      defer { try? FileManager.default.removeItem(at: root) }
      let first = RecoveryFileStore(root: root)
      try first.writeSource(unreadable)
      let (job, payload) = try captureBytes(first)
      let originalConsent = try coordinator(first).recoveryConsent()
      first.fault.withLock { $0 = fault }
      XCTAssertThrowsError(try coordinator(first).recoverPreservingData(originalConsent), "\(fault)")
      let restarted = RecoveryFileStore(root: root)
      let recovered = try coordinator(restarted)
      if try restarted.sessionRecoveryJournal()?.phase == .prepared {
        XCTAssertThrowsError(try recovered.restore())
        XCTAssertThrowsError(try recovered.establish(token: "not-admitted", userID: "other", replacing: nil))
      }
      let retryConsent = try recovered.recoveryConsent()
      try recovered.recoverPreservingData(retryConsent)
      let final = try XCTUnwrap(restarted.sessionRecoveryJournal())
      XCTAssertEqual(final.source, unreadable, "\(fault)")
      XCTAssertEqual(final.phase, .completed)
      let archived = root.appending(
        path: "SessionRecovery/\(final.id.uuidString)/Capture/payloads/\(job.id.uuidString)/photo.bin")
      XCTAssertEqual(try Data(contentsOf: archived), payload, "\(fault)")
      XCTAssertNil(try recovered.restore())
    }
  }

  func testConsentCannotClearAReplacementEvenWhenTheUserMatches() throws {
    let root = directory()
    defer { try? FileManager.default.removeItem(at: root) }
    let first = RecoveryFileStore(root: root)
    try first.writeSource(unreadable)
    let session = try coordinator(first)
    let consent = try session.recoveryConsent()
    let replacement = RecoveryFileStore(root: root)
    try replacement.writeSource(fixtureRecoverySource(refreshTokens: [nil, nil], sessionRecords: [nil, nil]))
    let peer = try coordinator(replacement)
    let next = try peer.establish(token: "replacement", userID: "same-account", replacing: nil)
    let before = try replacement.sessionRecoverySource()
    XCTAssertThrowsError(try session.recoverPreservingData(consent))
    XCTAssertEqual(try replacement.sessionRecoverySource(), before)
    XCTAssertEqual(try peer.current(incarnation: next.record.incarnation), next)
    XCTAssertNil(try replacement.sessionRecoveryJournal())
  }

  func testKnownPendingTerminationCannotBeBypassedEvenThroughAConstructedConsent() throws {
    let root = directory()
    defer { try? FileManager.default.removeItem(at: root) }
    let store = RecoveryFileStore(root: root)
    let session = try coordinator(store)
    let original = try session.establish(token: "old", userID: "account", replacing: nil)
    XCTAssertThrowsError(
      try session.end(incarnation: original.record.incarnation, reason: .accountDeletionRequested) { _ in
        throw RecoveryFixtureError.injected
      })
    let source = try store.sessionRecoverySource()
    XCTAssertThrowsError(try session.recoveryConsent())
    XCTAssertThrowsError(
      try session.recoverPreservingData(SharedSessionRecoveryConsent(source: source, preparedID: nil)))
    XCTAssertEqual(try store.sessionRecoverySource(), source)
    XCTAssertNil(try store.sessionRecoveryJournal())
  }

  func testAReplacementAfterAnInterruptedRecoveryIsNeverCleared() throws {
    let root = directory()
    defer { try? FileManager.default.removeItem(at: root) }
    let store = RecoveryFileStore(root: root)
    try store.writeSource(unreadable)
    let session = try coordinator(store)
    let consent = try session.recoveryConsent()
    store.fault.withLock { $0 = .beforeArchive }
    XCTAssertThrowsError(try session.recoverPreservingData(consent))
    // Simulates an out-of-protocol writer; ordinary establish is barred by the prepared journal.
    let replacement = fixtureRecoverySource(
      refreshTokens: [Data("new".utf8), nil], sessionRecords: [Data("new-record".utf8), nil])
    try store.writeSource(replacement)
    let liveCapture = FileUploadJobStore(directory: root)
    let replacementJob = UploadJob(
      destination: .session(id: "replacement-session", name: "Replacement"),
      payload: .file(name: "replacement.bin", mimeType: "application/octet-stream", byteCount: 2), note: nil,
      now: Date())
    try liveCapture.save(replacementJob)
    let persistedReplacement = try XCTUnwrap(liveCapture.load(id: replacementJob.id))
    let metadataURL = root.appending(path: "Capture/jobs/\(replacementJob.id.uuidString).json")
    let metadataBytes = try Data(contentsOf: metadataURL)
    let replacementBytes = Data([9, 8])
    let replacementURL = try liveCapture.writePayload(
      replacementBytes, jobID: replacementJob.id, fileName: "replacement.bin")
    let retry = try session.recoveryConsent()
    XCTAssertThrowsError(try session.recoverPreservingData(retry))
    XCTAssertEqual(try store.sessionRecoverySource(), replacement)
    XCTAssertEqual(try liveCapture.load(id: replacementJob.id), persistedReplacement)
    XCTAssertEqual(try Data(contentsOf: metadataURL), metadataBytes)
    XCTAssertEqual(try Data(contentsOf: replacementURL), replacementBytes)
    XCTAssertFalse(FileManager.default.fileExists(atPath: root.appending(path: "SessionRecovery").path()))
  }

  func testWrongServerRecoveryKeepsOriginalCredentialsAndDoesNotRebindThem() throws {
    let root = directory()
    defer { try? FileManager.default.removeItem(at: root) }
    let store = RecoveryFileStore(root: root)
    let original = try XCTUnwrap(
      SharedSessionCoordinator(tokenStore: store, baseURL: URL(string: "https://original.example.test")!))
    _ = try original.establish(token: "original-server-token", userID: "original-user", replacing: nil)
    let source = try store.sessionRecoverySource()
    let other = try coordinator(store)
    XCTAssertThrowsError(try other.restore())
    try other.recoverPreservingData(other.recoveryConsent())
    XCTAssertEqual(try store.sessionRecoveryJournal()?.source, source)
    XCTAssertNil(try other.restore())
  }

  func testPreparedRecoveryFencesEverySessionEntryPoint() throws {
    let root = directory()
    defer { try? FileManager.default.removeItem(at: root) }
    let store = RecoveryFileStore(root: root)
    try store.writeSource(unreadable)
    let session = try coordinator(store)
    let consent = try session.recoveryConsent()
    store.fault.withLock { $0 = .afterAllClears }
    XCTAssertThrowsError(try session.recoverPreservingData(consent))
    XCTAssertNil(try store.refreshToken())
    let identity = UUID()
    let expected = SharedSessionSnapshot(
      refreshToken: "old",
      record: SharedSessionRecord(
        incarnation: identity, baseURL: baseURL, userID: "old-user", refreshDigest: "irrelevant"))
    func assertFenced(_ action: () throws -> Void) {
      XCTAssertThrowsError(try action()) { error in
        guard case SharedSessionError.recoveryPending = error else {
          return XCTFail("Expected the prepared-recovery barrier")
        }
      }
    }
    assertFenced { _ = try session.restore() }
    assertFenced { _ = try session.current(incarnation: identity) }
    assertFenced { _ = try session.admission(incarnation: identity) }
    assertFenced { _ = try session.establish(token: "new", userID: "new-user", replacing: nil) }
    assertFenced { _ = try session.refresh(expected: expected, token: "rotated", userID: "old-user") }
    assertFenced { _ = try session.end(incarnation: identity) }
    assertFenced { _ = try session.recoverPendingTermination { _ in XCTFail("Cleanup bypassed recovery") } }
  }

  func testRecoverySerializesWithAnotherIndependentFileHandle() async throws {
    let root = directory()
    defer { try? FileManager.default.removeItem(at: root) }
    let first = RecoveryFileStore(root: root)
    try first.writeSource(unreadable)
    let second = RecoveryFileStore(root: root)
    let session = try coordinator(second)
    let consent = try session.recoveryConsent()
    let entered = DispatchSemaphore(value: 0)
    let release = DispatchSemaphore(value: 0)
    let attempted = DispatchSemaphore(value: 0)
    let finished = DispatchSemaphore(value: 0)
    defer { release.signal() }
    let holder = Task.detached {
      try first.withSharedSessionLock {
        entered.signal()
        _ = release.wait(timeout: .now() + 5)
      }
    }
    let acquired = await recoverySignal(entered)
    XCTAssertEqual(acquired, .success)
    let recovery = Task.detached {
      attempted.signal()
      try session.recoverPreservingData(consent)
      finished.signal()
    }
    let started = await recoverySignal(attempted)
    XCTAssertEqual(started, .success)
    let blocked = await recoverySignal(finished, seconds: 0.05)
    XCTAssertEqual(blocked, .timedOut)
    XCTAssertNil(try first.sessionRecoveryJournal())
    release.signal()
    try await holder.value
    try await recovery.value
    XCTAssertEqual(try second.sessionRecoveryJournal()?.phase, .completed)
  }

  @MainActor
  func testAnExistingAdapterWithoutRecoveryCapabilityKeepsItsDataAndOffersRetry() throws {
    let store = InMemoryTokenStore(refreshToken: "old-token")
    let raw = Data("invalid-record".utf8)
    try store.setSharedSessionRecord(raw)
    let auth = AuthController(
      environment: .production, tokenStore: store, transport: FakeTransport(), preferences: Fixtures.isolatedDefaults())
    auth.restore()
    XCTAssertEqual(auth.state, .restoring)
    XCTAssertEqual(auth.storedSessionRecoveryStatus, .unsupported)
    XCTAssertFalse(auth.canRecoverStoredSession)
    XCTAssertThrowsError(try auth.prepareStoredSessionRecovery())
    XCTAssertEqual(try store.sharedSessionRecord(), raw)
    XCTAssertEqual(try store.refreshToken(), "old-token")
  }

  @MainActor
  func testOldDialogConsentCannotRecoverANewerRestoreCandidate() async throws {
    for replacementIsWrongServer in [false, true] {
      let root = directory()
      defer { try? FileManager.default.removeItem(at: root) }
      let store = RecoveryFileStore(root: root)
      try store.writeSource(unreadable)
      let transport = FakeTransport()
      let auth = AuthController(
        environment: .production, tokenStore: store, transport: transport, preferences: Fixtures.isolatedDefaults())
      auth.restore()
      let oldConsentID = try auth.prepareStoredSessionRecovery()
      let peer = RecoveryFileStore(root: root)
      if replacementIsWrongServer {
        try peer.writeSource(fixtureRecoverySource(refreshTokens: [nil, nil], sessionRecords: [nil, nil]))
        let other = try XCTUnwrap(
          SharedSessionCoordinator(tokenStore: peer, baseURL: URL(string: "https://other.example.test")!))
        _ = try other.establish(token: "newer-server-token", userID: "other-user", replacing: nil)
      } else {
        try peer.writeSource(
          fixtureRecoverySource(
            refreshTokens: [Data("newer-token".utf8), Data("newer-private".utf8)],
            sessionRecords: [Data("newer-invalid-record".utf8), nil]))
      }
      let newer = try peer.sessionRecoverySource()
      auth.restore()  // A foreground refresh now offers a DIFFERENT candidate.
      XCTAssertTrue(auth.canRecoverStoredSession)
      do {
        try await auth.recoverStoredSession(consentID: oldConsentID)
        XCTFail("The old dialog recovered a different sign-in")
      } catch {
        guard case SharedSessionError.changed = error else { return XCTFail("Expected stale consent") }
      }
      XCTAssertEqual(try peer.sessionRecoverySource(), newer)
      XCTAssertNil(try peer.sessionRecoveryJournal())
      XCTAssertFalse(FileManager.default.fileExists(atPath: root.appending(path: "SessionRecovery").path()))
      let requests = await transport.requests
      XCTAssertTrue(requests.isEmpty)
    }
  }

  @MainActor
  func testControllerOffersExplicitRecoveryAndPerformsNoNetworkRequest() async throws {
    let root = directory()
    defer { try? FileManager.default.removeItem(at: root) }
    let store = RecoveryFileStore(root: root)
    try store.writeSource(unreadable)
    let transport = FakeTransport()
    let auth = AuthController(
      environment: .production, tokenStore: store, transport: transport, preferences: Fixtures.isolatedDefaults())
    auth.restore()
    XCTAssertEqual(auth.state, .restoring)
    XCTAssertTrue(auth.canRecoverStoredSession)
    let consentID = try auth.prepareStoredSessionRecovery()
    try await auth.recoverStoredSession(consentID: consentID)
    XCTAssertEqual(auth.state, .signedOut(nil))
    XCTAssertFalse(auth.canRecoverStoredSession)
    XCTAssertEqual(try store.sessionRecoveryJournal()?.source, unreadable)
    let requests = await transport.requests
    XCTAssertTrue(requests.isEmpty)
  }
}

private func recoverySignal(_ semaphore: DispatchSemaphore, seconds: Double = 3) async -> DispatchTimeoutResult {
  await withCheckedContinuation { continuation in
    DispatchQueue.global().async { continuation.resume(returning: semaphore.wait(timeout: .now() + seconds)) }
  }
}

// Synthetic persistent identities stay stable across separate fixture-store instances and deletions.
private func fixtureRecoverySource(refreshTokens: [Data?], sessionRecords: [Data?]) -> SharedSessionRecoverySource {
  func items(_ values: [Data?], prefix: String) -> [SharedSessionRecoveryItem] {
    values.enumerated().compactMap { index, value in
      value.map {
        SharedSessionRecoveryItem(
          persistentReference: Data("\(prefix)-\(index)".utf8), accessGroup: "fixture-\(index)", value: $0)
      }
    }
  }
  return SharedSessionRecoverySource(
    refreshTokens: items(refreshTokens, prefix: "refresh"), sessionRecords: items(sessionRecords, prefix: "record"))
}

private func fixtureValues(_ items: [SharedSessionRecoveryItem]) -> [Data?] {
  var values: [Data?] = [nil, nil]
  for item in items {
    guard let group = item.accessGroup, let index = Int(group.dropFirst("fixture-".count)),
      values.indices.contains(index)
    else { continue }
    values[index] = item.value
  }
  return values
}
