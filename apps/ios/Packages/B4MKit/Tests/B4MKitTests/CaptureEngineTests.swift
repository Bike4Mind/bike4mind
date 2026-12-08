import XCTest
import os

@testable import B4MKit

private actor ResumeInvalidationGate {
  private(set) var entered = false
  private(set) var sessions: [String] = []
  private var continuation: CheckedContinuation<Void, Never>?

  func pause() async {
    entered = true
    await withCheckedContinuation { continuation = $0 }
  }

  func record(_ sessionID: String) { sessions.append(sessionID) }

  func release() {
    let pending = continuation
    continuation = nil
    pending?.resume()
  }
}

final class CaptureEngineTests: XCTestCase {
  private let temp = TempDirectory()
  private let lake = CaptureDestination.lake(id: "lake-1", name: "Research")
  private let session = CaptureDestination.session(id: "sess-1", name: "Trip")
  private let clock = TestClock()

  private struct Rig {
    let engine: CaptureEngine
    let api: FakeCaptureAPI
    let uploader: FakeUploader
    let store: FileUploadJobStore
  }

  private func rig(
    api: FakeCaptureAPI = FakeCaptureAPI(), store: FileUploadJobStore? = nil,
    identifier: String = BackgroundSessionIdentifier.app, uploader: FakeUploader? = nil,
    didSendToSession: (@Sendable (String) async -> Void)? = nil,
    currentOwner: (@Sendable () async -> CaptureOwner?)? = nil
  ) -> Rig {
    let store = store ?? FileUploadJobStore(directory: temp.url)
    let uploader = uploader ?? FakeUploader(identifier: identifier)
    let clock = clock
    let engine = CaptureEngine(
      store: store, api: api, ownIdentifier: identifier, makeUploader: { _ in uploader }, now: { clock.now },
      sleep: { _ in }, configuration: Self.fastConfiguration,
      didSendToSession: didSendToSession, currentOwner: currentOwner)
    return Rig(engine: engine, api: api, uploader: uploader, store: store)
  }

  private static var fastConfiguration: CaptureEngine.Configuration {
    var configuration = CaptureEngine.Configuration()
    configuration.maxPollsPerPass = 3
    return configuration
  }

  /// Waits (briefly) for an async condition, since uploader events are consumed on another task.
  private func eventually(_ message: String = "condition", _ condition: () async -> Bool) async throws {
    for _ in 0..<200 {
      if await condition() { return }
      try await Task.sleep(for: .milliseconds(10))
    }
    XCTFail("timed out waiting for \(message)")
  }

  private func stage(_ rig: Rig, _ id: UUID) -> UploadStage? {
    try? rig.store.load(id: id)?.stage
  }

  private func only(_ jobs: [UploadJob]) throws -> UploadJob {
    try XCTUnwrap(jobs.first)
  }

  private func photo(_ name: String = "photo.jpg") -> ShareItem { .image(sharedFile(temp, name: name)) }

  func testResumeInvalidatesCompletedSessionBeforeWaitingForUnfinishedWork() async throws {
    let rig = rig()
    let completedJobs = try await rig.engine.enqueue([photo("done.jpg")], to: session, note: nil)
    var done = try only(completedJobs)
    done.stage = .done
    done.updatedAt = clock.now
    try rig.store.save(done)
    let uploadingJobs = try await rig.engine.enqueue([photo("live.jpg")], to: lake, note: nil)
    var live = try only(uploadingJobs)
    live.stage = .uploading
    live.uploadSession = BackgroundSessionIdentifier.app
    live.uploadTaskID = 42
    live.uploadAttempts = 1
    try rig.store.save(live)
    rig.uploader.adopt(jobID: live.id, taskID: 42)

    let gate = ResumeInvalidationGate()
    let uploader = rig.uploader
    let clock = clock
    let engine = CaptureEngine(
      store: rig.store, api: rig.api, ownIdentifier: BackgroundSessionIdentifier.app,
      makeUploader: { _ in uploader }, now: { clock.now }, sleep: { _ in await gate.pause() },
      configuration: Self.fastConfiguration, didSendToSession: { await gate.record($0) })
    let resumed = Task { await engine.resume() }
    defer { Task { await gate.release() } }
    try await eventually("reconciliation paused") { await gate.entered }
    let invalidated = await gate.sessions
    XCTAssertEqual(invalidated, ["sess-1"])
    await gate.release()
    await resumed.value
  }

  // MARK: - Happy paths

  func testDiscardAllLeavesNothingForTheNextAccountToSendOrList() async throws {
    let rig = rig()
    let queued = try only(try await rig.engine.enqueue([photo("queued.jpg")], to: lake, note: "private note"))
    let payload = rig.store.payloadURL(jobID: queued.id, fileName: "queued.jpg")
    XCTAssertTrue(FileManager.default.fileExists(atPath: payload.path(percentEncoded: false)))

    await rig.engine.discardAll()
    await rig.engine.resume()

    let remaining = await rig.engine.jobs()
    let calls = await rig.api.calls
    XCTAssertEqual(remaining, [])
    XCTAssertFalse(FileManager.default.fileExists(atPath: payload.path(percentEncoded: false)))
    XCTAssertEqual(calls, [])
    XCTAssertTrue(rig.uploader.started.isEmpty)
  }

  func testAnUploadFinishingAfterDiscardAllDoesNotBringItsJobBack() async throws {
    let rig = rig()
    let job = try only(try await rig.engine.submit([photo()], to: lake, note: nil))
    XCTAssertEqual(job.stage, .uploading)

    await rig.engine.discardAll()
    rig.uploader.finish(job.id)
    try await Task.sleep(for: .milliseconds(50))

    XCTAssertNil(try rig.store.load(id: job.id))
    let remaining = await rig.engine.jobs()
    XCTAssertEqual(remaining, [])
  }

  // MARK: - Ownership

  private let alice = CaptureOwner(userID: "user-a", baseURL: URL(string: "https://app.example.com")!)
  private let bob = CaptureOwner(userID: "user-b", baseURL: URL(string: "https://app.example.com")!)

  private func ownedRig(_ signedIn: OSAllocatedUnfairLock<CaptureOwner?>) -> Rig {
    rig(currentOwner: { signedIn.withLock { $0 } })
  }

  func testEnqueuedJobsRecordTheSignedInAccount() async throws {
    let signedIn = OSAllocatedUnfairLock<CaptureOwner?>(initialState: alice)
    let rig = ownedRig(signedIn)

    let job = try only(try await rig.engine.submit([photo()], to: lake, note: nil))

    XCTAssertEqual(try rig.store.load(id: job.id)?.owner, alice)
  }

  func testTheSameAccountKeepsItsCapturesAcrossAServerEndedSession() async throws {
    let signedIn = OSAllocatedUnfairLock<CaptureOwner?>(initialState: alice)
    let rig = ownedRig(signedIn)
    _ = try await rig.engine.submit([photo()], to: lake, note: nil)
    let stack = CaptureStack(
      engine: rig.engine, destinations: CaptureFixtures.destinationSource, submitter: CaptureFixtures.submitter,
      transcription: CaptureFixtures.transcription, destinationStore: InMemoryDestinationStore(),
      jobs: CaptureFixtures.jobs)

    signedIn.withLock { $0 = nil }
    await stack.signOut(keepingJobs: true)
    let listedWhileSignedOut = await rig.engine.jobs()
    let alice = alice
    signedIn.withLock { $0 = alice }
    await rig.engine.resume()

    XCTAssertEqual(listedWhileSignedOut, [])
    let listed = await rig.engine.jobs()
    XCTAssertEqual(listed.count, 1)
    XCTAssertEqual(listed.first?.owner, alice)
  }

  func testAnotherAccountNeverSendsOrListsTheLastAccountsCaptures() async throws {
    let signedIn = OSAllocatedUnfairLock<CaptureOwner?>(initialState: alice)
    let rig = ownedRig(signedIn)
    await rig.engine.resume()
    let queued = try only(try await rig.engine.enqueue([photo()], to: lake, note: "private note"))
    await rig.engine.releaseOwner()

    let bob = bob
    signedIn.withLock { $0 = bob }
    await rig.engine.resume()

    let listed = await rig.engine.jobs()
    let calls = await rig.api.calls
    XCTAssertEqual(listed, [])
    XCTAssertEqual(try rig.store.load(id: queued.id), queued)
    XCTAssertEqual(calls, [])
    XCTAssertTrue(rig.uploader.started.isEmpty)
  }

  func testAnExplicitSignOutWipesCapturesEvenForTheSameAccount() async throws {
    let signedIn = OSAllocatedUnfairLock<CaptureOwner?>(initialState: alice)
    let rig = ownedRig(signedIn)
    await rig.engine.resume()
    let queued = try only(try await rig.engine.enqueue([photo()], to: lake, note: nil))
    let stack = CaptureStack(
      engine: rig.engine, destinations: CaptureFixtures.destinationSource, submitter: CaptureFixtures.submitter,
      transcription: CaptureFixtures.transcription, destinationStore: InMemoryDestinationStore(),
      jobs: CaptureFixtures.jobs)

    await stack.signOut()
    await rig.engine.resume()

    XCTAssertNil(try rig.store.load(id: queued.id))
    let listed = await rig.engine.jobs()
    XCTAssertEqual(listed, [])
  }

  func testAnUploadFinishingAfterTheSessionEndedRecoversOnlyAfterItsAccountReturns() async throws {
    let signedIn = OSAllocatedUnfairLock<CaptureOwner?>(initialState: alice)
    let rig = ownedRig(signedIn)
    let job = try only(try await rig.engine.submit([photo()], to: lake, note: nil))
    XCTAssertEqual(job.stage, .uploading)

    await rig.engine.releaseOwner()
    signedIn.withLock { $0 = nil }
    rig.uploader.vanish(job.id)
    await rig.engine.handle(
      UploadEvent(jobID: job.id, taskID: try XCTUnwrap(job.uploadTaskID), outcome: .succeeded),
      from: try XCTUnwrap(job.uploadSession))

    XCTAssertEqual(try rig.store.load(id: job.id)?.stage, .uploading)
    let signedOutJobs = await rig.engine.jobs()
    XCTAssertTrue(signedOutJobs.isEmpty)
    let calls = await rig.api.calls
    XCTAssertEqual(calls.count, 1, "only the ticket was minted: \(calls)")

    let returningOwner = alice
    signedIn.withLock { $0 = returningOwner }
    await rig.engine.resume()
    XCTAssertEqual(rig.uploader.started.count, 2)
    XCTAssertEqual(try rig.store.load(id: job.id)?.ticket?.fileID, "file-2")
    rig.uploader.finish(job.id)
    try await eventually("the retained payload is delivered") { stage(rig, job.id) == .done }
    let resumedCalls = await rig.api.calls
    XCTAssertTrue(resumedCalls.contains(.addToLake(lake: "lake-1", file: "file-2")))
  }

  func testACompletedUploadFromAnEndedSessionCannotRegisterForAnotherAccount() async throws {
    let signedIn = OSAllocatedUnfairLock<CaptureOwner?>(initialState: alice)
    let rig = ownedRig(signedIn)
    let job = try only(try await rig.engine.submit([photo()], to: lake, note: nil))
    await rig.engine.releaseOwner()
    signedIn.withLock { $0 = nil }
    rig.uploader.vanish(job.id)
    await rig.engine.handle(
      UploadEvent(jobID: job.id, taskID: try XCTUnwrap(job.uploadTaskID), outcome: .succeeded),
      from: try XCTUnwrap(job.uploadSession))

    let otherOwner = bob
    signedIn.withLock { $0 = otherOwner }
    await rig.engine.resume()

    XCTAssertEqual(try rig.store.load(id: job.id)?.owner, alice)
    let listed = await rig.engine.jobs()
    XCTAssertTrue(listed.isEmpty)
    let calls = await rig.api.calls
    XCTAssertEqual(calls.count, 1)
    XCTAssertEqual(rig.uploader.started.count, 1)
  }

  func testAnExpiredLastUploadKeepsItsPayloadForExplicitRetryByItsAccount() async throws {
    let signedIn = OSAllocatedUnfairLock<CaptureOwner?>(initialState: alice)
    let rig = ownedRig(signedIn)
    var job = try only(try await rig.engine.submit([photo()], to: lake, note: nil))
    job.uploadAttempts = CaptureEngine.Configuration().maxUploadAttempts
    try rig.store.save(job)
    await rig.engine.releaseOwner()
    signedIn.withLock { $0 = nil }
    rig.uploader.vanish(job.id)
    await rig.engine.handle(
      UploadEvent(jobID: job.id, taskID: try XCTUnwrap(job.uploadTaskID), outcome: .succeeded),
      from: try XCTUnwrap(job.uploadSession))

    let returningOwner = alice
    signedIn.withLock { $0 = returningOwner }
    await rig.engine.resume()
    XCTAssertEqual(try rig.store.load(id: job.id)?.stage, .failed)
    XCTAssertTrue(FileManager.default.fileExists(atPath: rig.uploader.started[0].file.path))

    await rig.engine.retry(jobID: job.id)
    XCTAssertEqual(rig.uploader.started.count, 2)
    XCTAssertEqual(try rig.store.load(id: job.id)?.uploadAttempts, 1)
    rig.uploader.finish(job.id)
    try await eventually("the explicit retry delivers the retained payload") { stage(rig, job.id) == .done }
  }

  func testAnUploadFinishingInAFreshProcessIsRegisteredForTheSignedInAccount() async throws {
    let signedIn = OSAllocatedUnfairLock<CaptureOwner?>(initialState: alice)
    let first = ownedRig(signedIn)
    let job = try only(try await first.engine.submit([photo()], to: lake, note: nil))
    XCTAssertEqual(job.stage, .uploading)

    // The system relaunches the app in the background to deliver the finished PUT, before any resume().
    let second = rig(
      api: first.api, store: first.store, uploader: FakeUploader(), currentOwner: { signedIn.withLock { $0 } })
    await second.engine.reattach(identifier: BackgroundSessionIdentifier.app)
    second.uploader.adopt(job)
    second.uploader.finish(job.id)

    try await eventually("done") { stage(second, job.id) == .done }
    let calls = await second.api.calls
    XCTAssertTrue(calls.contains(.addToLake(lake: "lake-1", file: "file-1")), "\(calls)")
  }

  func testEndingTheSessionWhileTheAccountIsLookedUpLeavesNothingClaimed() async throws {
    let signedIn = OSAllocatedUnfairLock<CaptureOwner?>(initialState: alice)
    let setup = ownedRig(signedIn)
    await setup.engine.resume()
    let queued = try only(try await setup.engine.enqueue([photo()], to: lake, note: nil))

    let gate = ResumeInvalidationGate()
    let owner = alice
    let rig = rig(
      store: setup.store,
      currentOwner: {
        await gate.pause()
        return owner
      })
    let engine = rig.engine
    let resumed = Task { await engine.resume() }
    defer { Task { await gate.release() } }
    try await eventually("the account lookup is suspended") { await gate.entered }

    await rig.engine.releaseOwner()
    await gate.release()
    await resumed.value

    let listed = await rig.engine.jobs()
    let calls = await rig.api.calls
    XCTAssertEqual(listed, [])
    XCTAssertEqual(calls, [])
    XCTAssertTrue(rig.uploader.started.isEmpty)
    XCTAssertNotNil(try rig.store.load(id: queued.id))
  }

  func testKnownOwnerCleanupPreservesForeignUnknownCorruptAndOrphanPayloads() throws {
    let store = FileUploadJobStore(directory: temp.url)
    let owned = UploadJob(
      destination: lake, payload: .file(name: "a.bin", mimeType: "application/octet-stream", byteCount: 1), note: nil,
      now: clock.now, owner: alice)
    let foreign = UploadJob(
      destination: lake, payload: .file(name: "b.bin", mimeType: "application/octet-stream", byteCount: 1), note: nil,
      now: clock.now, owner: bob)
    let unknown = UploadJob(
      destination: lake, payload: .file(name: "old.bin", mimeType: "application/octet-stream", byteCount: 1), note: nil,
      now: clock.now)
    for job in [owned, foreign, unknown] { try store.save(job) }
    let ownedPayload = try store.writePayload(Data([1]), jobID: owned.id, fileName: "a.bin")
    let preserved = try [
      store.writePayload(Data([2]), jobID: foreign.id, fileName: "b.bin"),
      store.writePayload(Data([3]), jobID: unknown.id, fileName: "old.bin"),
      store.writePayload(Data([4]), jobID: UUID(), fileName: "orphan.bin"),
    ]
    let corruptID = UUID()
    let corrupt = temp.url.appending(path: "Capture/jobs/\(corruptID.uuidString).json")
    let raw = Data("unreadable legacy job".utf8)
    try raw.write(to: corrupt)
    let corruptPayload = try store.writePayload(Data([5]), jobID: corruptID, fileName: "unknown.bin")
    try store.removeForSessionEnd(owner: alice)
    XCTAssertNil(try store.load(id: owned.id))
    XCTAssertFalse(FileManager.default.fileExists(atPath: ownedPayload.path()))
    XCTAssertEqual(try store.load(id: foreign.id), foreign)
    XCTAssertEqual(try store.load(id: unknown.id), unknown)
    XCTAssertEqual(try Data(contentsOf: corrupt), raw)
    for (url, byte) in zip(preserved + [corruptPayload], [2, 3, 4, 5]) {
      XCTAssertEqual(try Data(contentsOf: url), Data([UInt8(byte)]))
    }
    try store.removeForSessionEnd(owner: nil)
    XCTAssertEqual(try store.load(id: foreign.id), foreign)
    XCTAssertEqual(try store.load(id: unknown.id), unknown)
    XCTAssertEqual(try Data(contentsOf: corrupt), raw)
  }

  func testSharedAdmissionNeverAdoptsOrDeletesUnknownAndForeignJobs() async throws {
    let store = FileUploadJobStore(directory: temp.url)
    let unknown = UploadJob(destination: lake, payload: .message("unassigned work"), note: nil, now: clock.now)
    let foreign = UploadJob(
      destination: lake, payload: .message("other account work"), note: nil, now: clock.now, owner: bob)
    try store.save(unknown)
    try store.save(foreign)
    let tokens = InMemoryTokenStore()
    let coordinator = try XCTUnwrap(SharedSessionCoordinator(tokenStore: tokens, baseURL: alice.baseURL))
    let login = try coordinator.establish(token: "refresh-a", userID: alice.userID, replacing: nil)
    let admission = try coordinator.admission(incarnation: login.record.incarnation)
    let api = FakeCaptureAPI()
    let uploader = FakeUploader()
    let engine = CaptureEngine(
      store: store, api: api, ownIdentifier: BackgroundSessionIdentifier.app, makeUploader: { _ in uploader },
      currentAdmission: { admission }, makeAdmittedAPI: { _ in api })
    await engine.resume()
    let jobs = await engine.jobs(admission: admission)
    XCTAssertTrue(jobs.isEmpty)
    XCTAssertEqual(try store.load(id: unknown.id), unknown)
    XCTAssertEqual(try store.load(id: foreign.id), foreign)
    let calls = await api.calls
    XCTAssertTrue(calls.isEmpty)
    XCTAssertTrue(uploader.started.isEmpty)
    await engine.discardAll()
    XCTAssertEqual(try store.load(id: unknown.id), unknown)
    XCTAssertEqual(try store.load(id: foreign.id), foreign)
  }

  func testCapturesWithNoRecordedOwnerArePreservedButNeverAdoptedAtSignIn() async throws {
    let store = FileUploadJobStore(directory: temp.url)
    let legacy = UploadJob(destination: lake, payload: .message("from before owners"), note: nil, now: clock.now)
    try store.save(legacy)
    XCTAssertNil(try store.load(id: legacy.id)?.owner)
    let signedIn = OSAllocatedUnfairLock<CaptureOwner?>(initialState: alice)
    let rig = rig(store: store, currentOwner: { signedIn.withLock { $0 } })

    await rig.engine.resume()

    XCTAssertEqual(try store.load(id: legacy.id), legacy)
    let listed = await rig.engine.jobs()
    XCTAssertTrue(listed.isEmpty)
    let calls = await rig.api.calls
    XCTAssertEqual(calls, [])
  }

  func testNothingIsSentOrListedWhileNoAccountIsSignedIn() async throws {
    let signedIn = OSAllocatedUnfairLock<CaptureOwner?>(initialState: nil)
    let rig = ownedRig(signedIn)

    do {
      _ = try await rig.engine.submit([photo()], to: lake, note: nil)
      XCTFail("expected a refusal")
    } catch {
      XCTAssertEqual(error as? CaptureOwnershipError, .noSignedInAccount)
    }
    let listed = await rig.engine.jobs()
    XCTAssertEqual(listed, [])
  }

  func testCaptureStackSignOutForgetsTheRememberedDestination() async throws {
    let destinations = InMemoryDestinationStore(lake)
    let stack = CaptureStack(
      engine: rig().engine, destinations: CaptureFixtures.destinationSource, submitter: CaptureFixtures.submitter,
      transcription: CaptureFixtures.transcription, destinationStore: destinations, jobs: CaptureFixtures.jobs)

    await stack.signOut()

    XCTAssertNil(destinations.lastDestination())
  }

  func testALakeCaptureRunsQueuedUploadingRegisteringDone() async throws {
    let rig = rig()
    let jobs = try await rig.engine.submit([photo()], to: lake, note: "from the trail")
    let job = try XCTUnwrap(jobs.first)

    XCTAssertEqual(job.stage, .uploading)
    XCTAssertEqual(job.uploadSession, BackgroundSessionIdentifier.app)
    XCTAssertEqual(job.uploadAttempts, 1)
    let started = try XCTUnwrap(rig.uploader.started.first)
    XCTAssertEqual(started.contentType, "image/jpeg")
    XCTAssertEqual(started.url.path(), "/put/1")
    XCTAssertTrue(FileManager.default.fileExists(atPath: started.file.path(percentEncoded: false)))

    rig.uploader.finish(job.id)
    try await eventually("done") { stage(rig, job.id) == .done }

    let calls = await rig.api.calls
    XCTAssertEqual(
      calls,
      [
        .createUpload(name: "photo.jpg", mime: "image/jpeg", size: 5),
        .fileStatus("file-1"),
        .setNotes(file: "file-1", notes: "from the trail"),
        .addToLake(lake: "lake-1", file: "file-1"),
      ])
    try await eventually("payload deleted once the file is attached") {
      !FileManager.default.fileExists(atPath: started.file.path(percentEncoded: false))
    }
  }

  func testNoNoteMeansNoNotesCall() async throws {
    let rig = rig()
    let job = try only(await rig.engine.submit([photo()], to: lake, note: "  "))
    rig.uploader.finish(job.id)
    try await eventually { stage(rig, job.id) == .done }
    let calls = await rig.api.calls
    XCTAssertFalse(calls.contains { if case .setNotes = $0 { true } else { false } })
  }

  func testASessionCaptureSendsAMessageCarryingTheFile() async throws {
    let rig = rig()
    let job = try only(await rig.engine.submit([photo("menu.jpg")], to: session, note: "what is good here?"))
    rig.uploader.finish(job.id)
    try await eventually { stage(rig, job.id) == .done }
    let calls = await rig.api.calls
    XCTAssertEqual(calls.last, .sendMessage(session: "sess-1", message: "what is good here?", files: ["file-1"]))
  }

  func testASessionCaptureReportsTheSessionItSentInto() async throws {
    let sent = SentSessions()
    let rig = rig(didSendToSession: { await sent.add($0) })
    let job = try only(await rig.engine.submit([photo("menu.jpg")], to: session, note: "what is good here?"))
    rig.uploader.finish(job.id)
    try await eventually { stage(rig, job.id) == .done }
    let ids = await sent.ids
    XCTAssertEqual(ids, ["sess-1"])
  }

  func testResumeReportsSessionsOfCompletedCapturesSentByAnotherProcess() async throws {
    let store = FileUploadJobStore(directory: temp.url)
    let extensionRig = rig(store: store, identifier: BackgroundSessionIdentifier.shareExtension)
    _ = try await extensionRig.engine.submit([.text("worth a look")], to: session, note: nil)
    let sent = SentSessions()
    let appRig = rig(store: store, didSendToSession: { await sent.add($0) })
    await appRig.engine.resume()
    let ids = await sent.ids
    XCTAssertEqual(ids, ["sess-1"])
  }

  func testASessionCaptureWithoutANoteNamesTheFile() async throws {
    let rig = rig()
    let job = try only(await rig.engine.submit([photo("menu.jpg")], to: session, note: nil))
    rig.uploader.finish(job.id)
    try await eventually { stage(rig, job.id) == .done }
    let calls = await rig.api.calls
    XCTAssertEqual(calls.last, .sendMessage(session: "sess-1", message: "Attached menu.jpg", files: ["file-1"]))
  }

  func testAScannedPDFQueuesOfflineAndResumesAsOneSessionAttachmentAfterRelaunch() async throws {
    let api = FakeCaptureAPI()
    await api.setCreateUploadError(APIError.offline)
    let first = rig(api: api)
    let source = temp.url.appending(path: "Scan.pdf")
    let bytes = Data("%PDF-1.7 scan payload".utf8)
    try bytes.write(to: source)
    let item = ShareItem.pdf(
      SharedFile(fileURL: source, fileName: "Scan.pdf", mimeType: "application/pdf", byteCount: bytes.count))
    let jobs = try await first.engine.submit([item], to: session, note: "Summarize this scan")
    XCTAssertEqual(jobs.count, 1)
    let job = try XCTUnwrap(jobs.first)
    XCTAssertEqual(job.stage, .queued)
    try FileManager.default.removeItem(at: source)

    await api.setCreateUploadError(nil)
    let relaunched = rig(api: api, store: FileUploadJobStore(directory: temp.url))
    await relaunched.engine.resume()
    let started = try XCTUnwrap(relaunched.uploader.started.first)
    XCTAssertEqual(relaunched.uploader.started.count, 1)
    XCTAssertEqual(started.contentType, "application/pdf")
    XCTAssertEqual(try Data(contentsOf: started.file), bytes)
    relaunched.uploader.finish(job.id)
    try await eventually { stage(relaunched, job.id) == .done }
    let calls = await api.calls
    XCTAssertEqual(calls.last, .sendMessage(session: "sess-1", message: "Summarize this scan", files: ["file-1"]))
  }

  func testSharedTextToASessionIsAMessageWithNoUpload() async throws {
    let rig = rig()
    let link = URL(string: "https://example.com/a")!
    let jobs = try await rig.engine.submit([.url(link), .text("remember this")], to: session, note: "fyi")
    XCTAssertEqual(jobs.map(\.stage), [.done, .done])
    let calls = await rig.api.calls
    XCTAssertEqual(
      calls,
      [
        .sendMessage(session: "sess-1", message: "https://example.com/a\n\nfyi", files: []),
        .sendMessage(session: "sess-1", message: "remember this\n\nfyi", files: []),
      ])
    XCTAssertTrue(rig.uploader.started.isEmpty)
  }

  func testSharedTextAndLinksToALakeBecomeTextFiles() async throws {
    let rig = rig()
    let jobs = try await rig.engine.submit(
      [.url(URL(string: "https://example.com/a")!), .text("a thought")], to: lake, note: nil)
    XCTAssertEqual(jobs.count, 2)
    let calls = await rig.api.calls
    XCTAssertEqual(calls.first, .createUpload(name: "Link - example.com.txt", mime: "text/plain", size: 22))
    XCTAssertTrue(
      calls.contains {
        if case .createUpload(let name, "text/plain", 9) = $0 { name.hasPrefix("Note ") } else { false }
      })
    let linkPayload = try XCTUnwrap(rig.uploader.started.first)
    XCTAssertEqual(try String(contentsOf: linkPayload.file, encoding: .utf8), "https://example.com/a\n")
  }

  func testEachSharedItemIsItsOwnJob() async throws {
    let rig = rig()
    let jobs = try await rig.engine.submit([photo("a.jpg"), photo("b.jpg")], to: lake, note: nil)
    XCTAssertEqual(jobs.count, 2)
    XCTAssertEqual(Set(rig.uploader.started.map(\.jobID)).count, 2)
    XCTAssertEqual(try rig.store.loadAll().count, 2)
  }

  // MARK: - Registration

  func testAFileStillScanningStaysRegisteringThenCompletesOnTheNextPass() async throws {
    let api = FakeCaptureAPI()
    await api.setStatuses([.pending, .scanning, .scanning])
    let rig = rig(api: api)
    let job = try only(await rig.engine.submit([photo()], to: lake, note: nil))
    rig.uploader.finish(job.id)
    try await eventually("registering with a scan note") {
      (try? rig.store.load(id: job.id))?.lastError == "Still being scanned"
    }
    XCTAssertEqual(stage(rig, job.id), .registering)

    await api.setStatuses([.clean])
    await rig.engine.resume()
    XCTAssertEqual(stage(rig, job.id), .done)
    let calls = await rig.api.calls
    XCTAssertEqual(calls.last, .addToLake(lake: "lake-1", file: "file-1"))
  }

  func testABlockedFileFailsTheJob() async throws {
    let api = FakeCaptureAPI()
    await api.setStatuses([.blocked])
    let rig = rig(api: api)
    let job = try only(await rig.engine.submit([photo()], to: lake, note: nil))
    rig.uploader.finish(job.id)
    try await eventually { stage(rig, job.id) == .failed }
    XCTAssertEqual(try rig.store.load(id: job.id)?.lastError, "The file was blocked by the server's scan.")
  }

  func testAnUnscannedLegacyRecordIsTreatedAsClean() async throws {
    let api = FakeCaptureAPI()
    await api.setStatuses([.unscanned])
    let rig = rig(api: api)
    let job = try only(await rig.engine.submit([photo()], to: lake, note: nil))
    rig.uploader.finish(job.id)
    try await eventually { stage(rig, job.id) == .done }
  }

  func testATransientAttachFailureKeepsTheJobRegisteringForTheNextPass() async throws {
    let api = FakeCaptureAPI()
    await api.setAttachError(APIError.offline)
    let rig = rig(api: api)
    let job = try only(await rig.engine.submit([photo()], to: lake, note: nil))
    rig.uploader.finish(job.id)
    try await eventually { (try? rig.store.load(id: job.id))?.lastError == "No connection." }
    XCTAssertEqual(stage(rig, job.id), .registering)

    await api.setAttachError(nil)
    await rig.engine.resume()
    XCTAssertEqual(stage(rig, job.id), .done)
  }

  func testAPermanentAttachRefusalFailsTheJob() async throws {
    let api = FakeCaptureAPI()
    await api.setAttachError(APIError.forbidden)
    let rig = rig(api: api)
    let job = try only(await rig.engine.submit([photo()], to: lake, note: nil))
    rig.uploader.finish(job.id)
    try await eventually { stage(rig, job.id) == .failed }
  }

  func testARefusedChatTurnFailsASessionCapture() async throws {
    let api = FakeCaptureAPI()
    await api.setAttachError(CaptureError.turnRefused(message: "Not enough credits"))
    let rig = rig(api: api)
    let job = try only(await rig.engine.submit([.text("hi")], to: session, note: nil))
    XCTAssertEqual(job.stage, .failed)
    XCTAssertEqual(job.lastError, "Not enough credits")
  }

  // MARK: - Non-idempotent chat send

  func testAnAmbiguousSendIsReconciledInsteadOfResent() async throws {
    let api = FakeCaptureAPI()
    await api.setAttachError(APIError.server(status: 504))
    let rig = rig(api: api)
    let job = try only(await rig.engine.submit([.text("hi")], to: session, note: nil))
    XCTAssertEqual(job.stage, .registering)
    XCTAssertNotNil(job.sendAttemptedAt, "the attempt is recorded before the request goes out")

    await api.setAttachError(nil)
    await api.setSentTurnLookup(.found(questID: "q-1"))
    await rig.engine.resume()

    XCTAssertEqual(stage(rig, job.id), .done)
    let calls = await rig.api.calls
    XCTAssertEqual(
      calls,
      [
        .sendMessage(session: "sess-1", message: "hi", files: []),
        .findSentTurn(session: "sess-1", message: "hi"),
      ], "the turn the server already holds is not posted (or charged) twice")
  }

  func testAnAmbiguousSendThatNeverLandedIsSentAgain() async throws {
    let api = FakeCaptureAPI()
    await api.setAttachError(APIError.offline)
    let rig = rig(api: api)
    let job = try only(await rig.engine.submit([.text("hi")], to: session, note: nil))

    await api.setAttachError(nil)
    await rig.engine.resume()

    XCTAssertEqual(stage(rig, job.id), .done)
    let sends = await rig.api.calls.filter { if case .sendMessage = $0 { true } else { false } }
    XCTAssertEqual(sends.count, 2)
  }

  func testAnUncheckableSendFailsAndAnExplicitRetrySendsIt() async throws {
    let api = FakeCaptureAPI()
    await api.setAttachError(APIError.server(status: 502))
    let rig = rig(api: api)
    let job = try only(await rig.engine.submit([.text("hi")], to: session, note: nil))

    await api.setAttachError(nil)
    await api.setSentTurnLookup(.inconclusive)
    await rig.engine.resume()
    let failed = try XCTUnwrap(try rig.store.load(id: job.id))
    XCTAssertEqual(failed.stage, .failed)
    XCTAssertEqual(failed.lastError, "This may already be in the conversation. Retry to send it again.")

    await rig.engine.retry(jobID: job.id)
    XCTAssertEqual(stage(rig, job.id), .done)
    let calls = await rig.api.calls
    XCTAssertEqual(calls.last, .sendMessage(session: "sess-1", message: "hi", files: []))
  }

  func testPersistentServerErrorsWhileRegisteringEventuallyFailTheJob() async throws {
    let api = FakeCaptureAPI()
    await api.setAttachError(APIError.server(status: 503))
    var configuration = Self.fastConfiguration
    configuration.maxRegisterFailures = 3
    let store = FileUploadJobStore(directory: temp.url)
    let clock = clock
    let engine = CaptureEngine(
      store: store, api: api, ownIdentifier: BackgroundSessionIdentifier.app,
      makeUploader: { _ in FakeUploader(identifier: BackgroundSessionIdentifier.app) }, now: { clock.now },
      sleep: { _ in }, configuration: configuration)
    let job = try only(await engine.submit([photo()], to: lake, note: nil))
    var registering = try XCTUnwrap(try store.load(id: job.id))
    registering.stage = .registering
    registering.ticket = UploadTicket(
      fileID: "file-1", uploadURL: URL(string: "https://s3.example.test/put/1")!, expiresAt: clock.now)
    try store.save(registering)

    for _ in 0..<5 { await engine.resume() }

    let final = try XCTUnwrap(try store.load(id: job.id))
    XCTAssertEqual(final.stage, .failed)
    XCTAssertEqual(final.registerFailures, 3)
  }

  func testAStoreThatCannotSaveDoesNotSpin() async throws {
    let store = UnwritableJobStore(FileUploadJobStore(directory: temp.url))
    let clock = clock
    let api = FakeCaptureAPI()
    let engine = CaptureEngine(
      store: store, api: api, ownIdentifier: BackgroundSessionIdentifier.app,
      makeUploader: { _ in FakeUploader(identifier: BackgroundSessionIdentifier.app) }, now: { clock.now },
      sleep: { _ in }, configuration: Self.fastConfiguration)
    _ = try await engine.enqueue([.text("hi")], to: session, note: nil)
    store.failSaves = true

    await engine.resume()

    let calls = await api.calls
    XCTAssertTrue(calls.isEmpty, "nothing is sent that the store could not record")
  }

  func testOldJobRecordsWithoutTheNewFieldsStillDecode() throws {
    let legacy = """
      {"id":"6F9619FF-8B86-D011-B42D-00C04FC964FF","destination":{"session":{"id":"s","name":"n"}},
       "payload":{"message":{"_0":"hi"}},"createdAt":"2026-11-01T00:00:00Z","stage":"registering",
       "uploadAttempts":0,"updatedAt":"2026-11-01T00:00:00Z"}
      """
    let decoder = JSONDecoder()
    decoder.dateDecodingStrategy = .iso8601
    let job = try decoder.decode(UploadJob.self, from: Data(legacy.utf8))
    XCTAssertEqual(job.registerFailures, 0)
    XCTAssertNil(job.sendAttemptedAt)
  }

  // MARK: - Starting an upload

  func testATransientCreateUploadFailureLeavesTheJobQueuedForRetry() async throws {
    let api = FakeCaptureAPI()
    await api.setCreateUploadError(APIError.offline)
    let rig = rig(api: api)
    let job = try only(await rig.engine.submit([photo()], to: lake, note: nil))
    XCTAssertEqual(job.stage, .queued)
    XCTAssertEqual(job.lastError, "No connection.")
    XCTAssertTrue(rig.uploader.started.isEmpty)

    await api.setCreateUploadError(nil)
    await rig.engine.resume()
    XCTAssertEqual(stage(rig, job.id), .uploading)
  }

  func testAServerRejectionFailsTheJobWithItsMessage() async throws {
    let api = FakeCaptureAPI()
    await api.setCreateUploadError(CaptureError.rejected(message: "File type not supported"))
    let rig = rig(api: api)
    let job = try only(await rig.engine.submit([photo()], to: lake, note: nil))
    XCTAssertEqual(job.stage, .failed)
    XCTAssertEqual(job.lastError, "File type not supported")
  }

  func testAMissingPayloadFailsTheJob() async throws {
    let rig = rig()
    let job = try only(await rig.engine.enqueue([photo()], to: lake, note: nil))
    rig.store.discardPayload(jobID: job.id)
    await rig.engine.resume()
    XCTAssertEqual(stage(rig, job.id), .failed)
  }

  func testEnqueueRollsBackEarlierJobsWhenALaterItemCannotBeStaged() async throws {
    let rig = rig()
    let missing = ShareItem.file(
      SharedFile(fileURL: temp.url.appending(path: "gone.bin"), fileName: "gone.bin", mimeType: "x/y", byteCount: 1))
    do {
      _ = try await rig.engine.enqueue([photo(), missing], to: lake, note: nil)
      XCTFail("expected failure")
    } catch {}
    XCTAssertEqual(try rig.store.loadAll(), [])
  }

  // MARK: - Failed uploads

  func testAFailedPUTIsRequeuedWithAFreshTicket() async throws {
    let rig = rig()
    let job = try only(await rig.engine.submit([photo()], to: lake, note: nil))
    rig.uploader.finish(job.id, outcome: .failed(status: 403))
    try await eventually("second PUT") { (try? rig.store.load(id: job.id))?.uploadAttempts == 2 }
    let reloaded = try XCTUnwrap(try rig.store.load(id: job.id))
    XCTAssertEqual(reloaded.stage, .uploading)
    XCTAssertEqual(reloaded.uploadAttempts, 2)
    XCTAssertEqual(rig.uploader.started.last?.url.path(), "/put/2")
  }

  func testPUTAttemptsAreBounded() async throws {
    let rig = rig()
    let job = try only(await rig.engine.submit([photo()], to: lake, note: nil))
    for attempt in 1...3 {
      try await eventually("PUT \(attempt)") { rig.uploader.started.count == attempt }
      rig.uploader.finish(job.id, outcome: .failed(status: nil))
    }
    try await eventually("failure") { stage(rig, job.id) == .failed }
    XCTAssertEqual(try rig.store.load(id: job.id)?.lastError, "Upload interrupted.")
    XCTAssertEqual(rig.uploader.started.count, 3)
  }

  func testAFailedJobCanBeRetried() async throws {
    let api = FakeCaptureAPI()
    await api.setCreateUploadError(CaptureError.rejected(message: "nope"))
    let rig = rig(api: api)
    let job = try only(await rig.engine.submit([photo()], to: lake, note: nil))
    XCTAssertEqual(job.stage, .failed)

    await api.setCreateUploadError(nil)
    await rig.engine.retry(jobID: job.id)
    XCTAssertEqual(stage(rig, job.id), .uploading)
    XCTAssertNil(try rig.store.load(id: job.id)?.lastError)
  }

  func testRetryIgnoresJobsThatAreNotFailed() async throws {
    let rig = rig()
    let job = try only(await rig.engine.submit([photo()], to: lake, note: nil))
    await rig.engine.retry(jobID: job.id)
    XCTAssertEqual(rig.uploader.started.count, 1)
  }

  func testDiscardRemovesTheJobAndItsPayload() async throws {
    let rig = rig()
    let job = try only(await rig.engine.submit([photo()], to: lake, note: nil))
    let file = try XCTUnwrap(rig.uploader.started.first?.file)
    await rig.engine.discard(jobID: job.id)
    XCTAssertNil(try rig.store.load(id: job.id))
    XCTAssertFalse(FileManager.default.fileExists(atPath: file.path(percentEncoded: false)))
  }

  func testAStaleCompletionEventIsIgnored() async throws {
    let rig = rig()
    let job = try only(await rig.engine.submit([photo()], to: lake, note: nil))
    await rig.engine.handle(
      UploadEvent(jobID: job.id, taskID: 9_999, outcome: .succeeded), from: BackgroundSessionIdentifier.app)
    XCTAssertEqual(stage(rig, job.id), .uploading, "an event for a task the job no longer owns changes nothing")
    await rig.engine.handle(
      UploadEvent(jobID: job.id, taskID: try XCTUnwrap(job.uploadTaskID), outcome: .succeeded),
      from: BackgroundSessionIdentifier.shareExtension)
    XCTAssertEqual(stage(rig, job.id), .uploading, "nor does one from a session that does not own it")
  }

  // MARK: - App killed mid-upload

  func testAFreshEngineInARelaunchedProcessFinishesAnUploadStartedByTheOldOne() async throws {
    // Process 1 (the share extension) starts the upload and is reaped.
    let extensionRig = rig(identifier: BackgroundSessionIdentifier.shareExtension)
    let job = try only(await extensionRig.engine.submit([photo()], to: lake, note: "n"))
    XCTAssertEqual(job.uploadSession, BackgroundSessionIdentifier.shareExtension)

    // The system finishes the PUT and relaunches the app with the extension's session identifier.
    let reattached = FakeUploader(identifier: BackgroundSessionIdentifier.shareExtension)
    let appEngine = CaptureEngine(
      store: extensionRig.store, api: extensionRig.api, ownIdentifier: BackgroundSessionIdentifier.app,
      makeUploader: { $0 == BackgroundSessionIdentifier.shareExtension ? reattached : FakeUploader(identifier: $0) },
      now: { [clock] in clock.now }, sleep: { _ in }, configuration: Self.fastConfiguration)
    await appEngine.reattach(identifier: BackgroundSessionIdentifier.shareExtension)
    reattached.adopt(job)  // the relaunched session knows the task it ran
    reattached.finish(job.id)

    try await eventually("done in the app") { stage(extensionRig, job.id) == .done }
    let calls = await extensionRig.api.calls
    XCTAssertEqual(calls.last, .addToLake(lake: "lake-1", file: "file-1"))
  }

  func testAnUploadThatDiedWithItsProcessIsRequeuedOnRelaunch() async throws {
    let first = rig()
    let job = try only(await first.engine.submit([photo()], to: lake, note: nil))
    XCTAssertEqual(first.uploader.started.count, 1)

    // New process: same store, a session that no longer lists the task, and no completion event.
    let second = rig(api: first.api, store: first.store, uploader: FakeUploader())
    await second.engine.resume()

    XCTAssertEqual(second.uploader.started.count, 1, "re-queued and started again under a fresh ticket")
    let reloaded = try XCTUnwrap(try second.store.load(id: job.id))
    XCTAssertEqual(reloaded.stage, .uploading)
    XCTAssertEqual(reloaded.uploadAttempts, 2)
  }

  func testAnUploadStillRunningInTheSessionSurvivesRelaunchUntouched() async throws {
    let first = rig()
    let job = try only(await first.engine.submit([photo()], to: lake, note: nil))
    // The same session object (the system kept the task) is reattached by the new engine.
    let second = rig(api: first.api, store: first.store, uploader: first.uploader)
    await second.engine.resume()
    XCTAssertEqual(first.uploader.started.count, 1)
    XCTAssertEqual(try second.store.load(id: job.id)?.uploadAttempts, 1)
  }

  func testAnUploadThatKeepsDyingEventuallyFailsInsteadOfLooping() async throws {
    let first = rig()
    let job = try only(await first.engine.submit([photo()], to: lake, note: nil))
    var current = first
    for _ in 0..<3 {
      current = rig(api: first.api, store: first.store, uploader: FakeUploader())
      await current.engine.resume()
    }
    XCTAssertEqual(stage(current, job.id), .failed)
  }

  func testRegisteringJobsResumeAfterARelaunch() async throws {
    let first = rig()
    let job = try only(await first.engine.submit([photo()], to: lake, note: nil))
    first.uploader.finish(job.id)
    try await eventually { stage(first, job.id) == .done }
    // A second job reaches registering, then the process dies before attaching it.
    var stuck = UploadJob(
      id: UUID(), destination: lake, payload: .file(name: "x.jpg", mimeType: "image/jpeg", byteCount: 5), note: nil,
      now: clock.now)
    stuck.stage = .registering
    stuck.ticket = UploadTicket(
      fileID: "file-77", uploadURL: URL(string: "https://s3.example.test/x")!, expiresAt: .distantFuture)
    try first.store.save(stuck)

    let second = rig(api: first.api, store: first.store, uploader: FakeUploader())
    await second.engine.resume()
    XCTAssertEqual(stage(second, stuck.id), .done)
    let calls = await first.api.calls
    XCTAssertEqual(calls.last, .addToLake(lake: "lake-1", file: "file-77"))
  }

  func testOldFinishedJobsArePrunedOnResume() async throws {
    let rig = rig()
    let job = try only(await rig.engine.submit([.text("x")], to: session, note: nil))
    XCTAssertEqual(job.stage, .done)
    clock.advance(by: 25 * 60 * 60)
    await rig.engine.resume()
    XCTAssertNil(try rig.store.load(id: job.id))
  }

  // MARK: - Reconciler (pure)

  func testReconcilerRules() {
    let now = Date(timeIntervalSince1970: 1_800_000_000)
    func job(session: String?, age: TimeInterval = 0) -> UploadJob {
      var job = UploadJob(destination: lake, payload: .message("x"), note: nil, now: now.addingTimeInterval(-age))
      job.stage = .uploading
      job.uploadSession = session
      return job
    }
    let own = BackgroundSessionIdentifier.app
    let foreign = BackgroundSessionIdentifier.shareExtension
    func requeue(_ job: UploadJob, live: Set<UUID> = []) -> Bool {
      UploadReconciler.shouldRequeue(job, liveJobIDs: live, ownIdentifier: own, now: now, foreignStaleAfter: 1_800)
    }

    let mine = job(session: own)
    XCTAssertTrue(requeue(mine), "own session no longer lists the task")
    XCTAssertFalse(requeue(mine, live: [mine.id]), "own task is still running")
    XCTAssertFalse(requeue(job(session: foreign, age: 60)), "the extension's fresh upload is left to the system")
    XCTAssertTrue(requeue(job(session: foreign, age: 3_600)), "the extension's upload went silent for too long")
    XCTAssertTrue(requeue(job(session: nil)))
    var queued = job(session: own)
    queued.stage = .queued
    XCTAssertFalse(requeue(queued))
  }

  func testObserversSeeInitialQueuedUploadingAndLatestCompletion() async throws {
    let rig = rig()
    let stream = await rig.engine.updates()
    var iterator = stream.makeAsyncIterator()
    let initial = await iterator.next()
    XCTAssertEqual(initial?.map(\.stage), [])
    let job = try only(await rig.engine.enqueue([photo()], to: lake, note: nil))
    let queued = await iterator.next()
    XCTAssertEqual(queued?.map(\.stage), [.queued])
    await rig.engine.resume()
    let uploading = await iterator.next()
    XCTAssertEqual(uploading?.map(\.stage), [.uploading])
    rig.uploader.finish(job.id)
    while let jobs = await iterator.next() {
      if jobs.first?.stage == .done { return }
      XCTAssertEqual(jobs.map(\.stage), [.registering])
    }
    XCTFail("Updates ended before completion")
  }
}

extension FakeUploader {
  /// Makes a relaunched session aware of a task that was started by another process.
  func adopt(_ job: UploadJob) {
    adopt(jobID: job.id, taskID: job.uploadTaskID ?? -1)
  }
}

/// Delegates to a real store; saves fail once `failSaves` is set (a full disk).
private final class UnwritableJobStore: UploadJobStore, @unchecked Sendable {
  private let base: FileUploadJobStore
  private let lock = NSLock()
  private var _failSaves = false

  init(_ base: FileUploadJobStore) { self.base = base }

  var failSaves: Bool {
    get { lock.withLock { _failSaves } }
    set { lock.withLock { _failSaves = newValue } }
  }

  func loadAll() throws -> [UploadJob] { try base.loadAll() }
  func load(id: UUID) throws -> UploadJob? { try base.load(id: id) }
  func save(_ job: UploadJob) throws {
    if failSaves { throw CocoaError(.fileWriteOutOfSpace) }
    try base.save(job)
  }
  func remove(id: UUID) throws { try base.remove(id: id) }
  func removeAll() throws { try base.removeAll() }
  func payloadURL(jobID: UUID, fileName: String) -> URL { base.payloadURL(jobID: jobID, fileName: fileName) }
  func stagePayload(copying source: URL, jobID: UUID, fileName: String) throws -> URL {
    try base.stagePayload(copying: source, jobID: jobID, fileName: fileName)
  }
  func writePayload(_ data: Data, jobID: UUID, fileName: String) throws -> URL {
    try base.writePayload(data, jobID: jobID, fileName: fileName)
  }
  func discardPayload(jobID: UUID) { base.discardPayload(jobID: jobID) }
}

private actor SentSessions {
  private(set) var ids: [String] = []
  func add(_ id: String) { ids.append(id) }
}
