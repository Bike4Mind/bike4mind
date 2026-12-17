import XCTest

@testable import B4MKit

final class RecordingFetch: @unchecked Sendable {
  private let lock = NSLock()
  private var statuses: [Int]
  private let body: Data
  private(set) var requests: [URLRequest] = []
  private(set) var temporaries: [URL] = []

  init(statuses: [Int], body: Data = Data("# hi".utf8)) {
    self.statuses = statuses
    self.body = body
  }

  func fetch(_ request: URLRequest, maxBytes: Int) async throws -> (URL, URLResponse) {
    let status: Int = lock.withLock {
      requests.append(request)
      return statuses.count > 1 ? statuses.removeFirst() : statuses[0]
    }
    let temporary = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    try body.write(to: temporary)
    lock.withLock { temporaries.append(temporary) }
    let response = HTTPURLResponse(url: request.url!, statusCode: status, httpVersion: nil, headerFields: nil)!
    return (temporary, response)
  }
}

final class LakeFileDownloaderTests: XCTestCase {
  private var directory: URL!

  override func setUp() {
    directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
  }

  override func tearDown() {
    try? FileManager.default.removeItem(at: directory)
  }

  func testDownloadsWithoutAuthorizationIntoAPerFileFolder() async throws {
    let recorder = RecordingFetch(statuses: [200])
    let downloader = LakeFileDownloader(directory: directory, fetch: recorder.fetch)
    let local = try await downloader.download(
      from: URL(string: "https://bucket.test/a?sig=1")!, fileID: "f1", fileName: "../notes.md")

    XCTAssertEqual(local, directory.appendingPathComponent("f1/notes.md"))
    XCTAssertEqual(try String(contentsOf: local, encoding: .utf8), "# hi")
    XCTAssertNil(recorder.requests.first?.value(forHTTPHeaderField: "Authorization"))

    downloader.removeFiles(fileID: "f1")
    XCTAssertFalse(FileManager.default.fileExists(atPath: local.path))
  }

  func testNonSuccessStatusThrows() async {
    let downloader = LakeFileDownloader(directory: directory, fetch: RecordingFetch(statuses: [403]).fetch)
    do {
      _ = try await downloader.download(from: URL(string: "https://bucket.test/a")!, fileID: "f1", fileName: "a")
      XCTFail("expected a failure")
    } catch {
      XCTAssertEqual(error as? LakeFileDownloadError, .http(status: 403))
    }
  }

  func testRefusesAFileOverTheCap() async throws {
    let listed = RecordingFetch(statuses: [200])
    let capped = LakeFileDownloader(directory: directory, maxBytes: 3, fetch: listed.fetch)
    do {
      _ = try await capped.download(
        from: URL(string: "https://bucket.test/a")!, fileID: "f1", fileName: "a", expectedSize: 4)
      XCTFail("expected a failure")
    } catch {
      XCTAssertEqual(error as? LakeFileDownloadError, .tooLarge)
    }
    XCTAssertTrue(listed.requests.isEmpty)

    let unlistedFetch = RecordingFetch(statuses: [200])
    let unlisted = LakeFileDownloader(directory: directory, maxBytes: 3, fetch: unlistedFetch.fetch)
    do {
      _ = try await unlisted.download(from: URL(string: "https://bucket.test/a")!, fileID: "f1", fileName: "a")
      XCTFail("expected a failure")
    } catch {
      XCTAssertEqual(error as? LakeFileDownloadError, .tooLarge)
    }
    XCTAssertFalse(FileManager.default.fileExists(atPath: directory.appendingPathComponent("f1/a").path))
    XCTAssertEqual(unlistedFetch.temporaries.count, 1)
    XCTAssertFalse(unlistedFetch.temporaries.contains { FileManager.default.fileExists(atPath: $0.path) })
  }

  func testUsesASanitizedFileIDWhenTheNameIsUnusable() async throws {
    let downloader = LakeFileDownloader(directory: directory, fetch: RecordingFetch(statuses: [200]).fetch)
    let local = try await downloader.download(
      from: URL(string: "https://bucket.test/a")!, fileID: "x/../f1", fileName: "..")
    XCTAssertEqual(local, directory.appendingPathComponent("f1/f1"))
  }

  func testRemovesEveryOtherFilesDownload() async throws {
    let downloader = LakeFileDownloader(directory: directory, fetch: RecordingFetch(statuses: [200]).fetch)
    let kept = try await downloader.download(from: URL(string: "https://bucket.test/a")!, fileID: "f1", fileName: "a")
    let stale = try await downloader.download(from: URL(string: "https://bucket.test/b")!, fileID: "f2", fileName: "b")
    downloader.removeFiles(except: "f1")
    XCTAssertTrue(FileManager.default.fileExists(atPath: kept.path))
    XCTAssertFalse(FileManager.default.fileExists(atPath: stale.path))
  }

  func testPreviewReadsOnlyThePreviewBytesOfAFile() throws {
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    let big = directory.appendingPathComponent("big.txt")
    try Data(repeating: 0x61, count: LakeFileDownloader.maxPreviewBytes + 10).write(to: big)
    let preview = try LakeFileDownloader.previewText(contentsOf: big)
    XCTAssertTrue(preview.truncated)
    XCTAssertEqual(preview.text.utf8.count, LakeFileDownloader.maxPreviewBytes)
  }

  func testSanitizesFileNames() {
    XCTAssertEqual(LakeFileDownloader.sanitizedComponent("../a.md", fallback: "f1"), "a.md")
    XCTAssertEqual(LakeFileDownloader.sanitizedComponent("", fallback: "f1"), "f1")
    XCTAssertEqual(LakeFileDownloader.sanitizedComponent("a/b", fallback: "f1"), "b")
    XCTAssertEqual(LakeFileDownloader.sanitizedComponent("..", fallback: "f1"), "f1")
    XCTAssertEqual(LakeFileDownloader.sanitizedComponent("dir/..", fallback: "f1"), "f1")
  }

  func testPreviewTextCapsAndDecodesLossily() {
    let big = Data(repeating: 0x61, count: LakeFileDownloader.maxPreviewBytes + 10)
    let capped = LakeFileDownloader.previewText(big)
    XCTAssertTrue(capped.truncated)
    XCTAssertEqual(capped.text.utf8.count, LakeFileDownloader.maxPreviewBytes)

    let invalid = LakeFileDownloader.previewText(Data([0x68, 0xFF, 0x69]))
    XCTAssertFalse(invalid.truncated)
    XCTAssertEqual(invalid.text, "h\u{FFFD}i")
  }

  // MARK: - Streaming fetch

  private let url = URL(string: "https://bucket.test/a?sig=1")!

  private func streaming(
    _ plan: StreamingStub.Plan, maxBytes: Int, cache: URLCache? = nil
  ) -> (LakeFileDownloader, URL) {
    StreamingStub.reset(plan)
    let configuration = URLSessionConfiguration.ephemeral
    configuration.protocolClasses = [StreamingStub.self]
    if let cache { configuration.urlCache = cache }
    let temporary = directory.appendingPathComponent("tmp", isDirectory: true)
    try? FileManager.default.createDirectory(at: temporary, withIntermediateDirectories: true)
    let fetch = LakeFileDownloader.streamingFetch(configuration: configuration, temporaryDirectory: temporary)
    let downloads = directory.appendingPathComponent("files", isDirectory: true)
    return (LakeFileDownloader(directory: downloads, maxBytes: maxBytes, fetch: fetch), temporary)
  }

  private func leftovers(in temporary: URL) -> [String] {
    (try? FileManager.default.contentsOfDirectory(atPath: temporary.path)) ?? []
  }

  private func waitForStop() async throws {
    for _ in 0..<200 where !StreamingStub.state.value.stopped {
      try await Task.sleep(for: .milliseconds(10))
    }
  }

  func testStreamingStopsAnUnlistedBodyOnceItPassesTheCap() async throws {
    let (downloader, temporary) = streaming(.init(chunks: 64), maxBytes: 256 * 1_024)
    do {
      _ = try await downloader.download(from: url, fileID: "f1", fileName: "a")
      XCTFail("expected a failure")
    } catch {
      XCTAssertEqual(error as? LakeFileDownloadError, .tooLarge)
    }
    try await waitForStop()
    let state = StreamingStub.state.value
    XCTAssertFalse(state.completed)
    XCTAssertLessThan(state.sent, 64)
    XCTAssertEqual(leftovers(in: temporary), [])
    XCTAssertFalse(FileManager.default.fileExists(atPath: directory.appendingPathComponent("files/f1").path))
  }

  func testStreamingRefusesADeclaredLengthOverTheCap() async throws {
    // The body itself fits, so only the declared length can refuse it.
    let plan = StreamingStub.Plan(
      headers: ["Content-Length": "\(4 * 1_024 * 1_024)"], chunk: 1_024, chunks: 64, delay: 0.005)
    let (downloader, temporary) = streaming(plan, maxBytes: 256 * 1_024)
    do {
      _ = try await downloader.download(from: url, fileID: "f1", fileName: "a")
      XCTFail("expected a failure")
    } catch {
      XCTAssertEqual(error as? LakeFileDownloadError, .tooLarge)
    }
    try await waitForStop()
    XCTAssertFalse(StreamingStub.state.value.completed)
    XCTAssertLessThan(StreamingStub.state.value.sent, 64)
    XCTAssertEqual(leftovers(in: temporary), [])
  }

  func testStreamingWritesABodyAtExactlyTheCap() async throws {
    let (downloader, temporary) = streaming(.init(chunk: 1_024, chunks: 4), maxBytes: 4 * 1_024)
    let local = try await downloader.download(from: url, fileID: "f1", fileName: "a.bin")
    XCTAssertEqual(try Data(contentsOf: local), Data(repeating: 0x61, count: 4 * 1_024))
    XCTAssertNil(StreamingStub.state.value.request?.value(forHTTPHeaderField: "Authorization"))
    XCTAssertEqual(leftovers(in: temporary), [])
  }

  func testStreamingKeepsTheBodyOutOfTheURLCache() async throws {
    let cache = URLCache(memoryCapacity: 16 * 1_024 * 1_024, diskCapacity: 0)
    let plan = StreamingStub.Plan(headers: ["Cache-Control": "max-age=3600"], chunk: 1_024, chunks: 4, cacheable: true)
    let (downloader, _) = streaming(plan, maxBytes: 4 * 1_024, cache: cache)
    _ = try await downloader.download(from: url, fileID: "f1", fileName: "a.bin")
    try await Task.sleep(for: .milliseconds(200))
    XCTAssertNil(cache.cachedResponse(for: URLRequest(url: url)))
  }

  func testStreamingReportsARefusedURL() async throws {
    let (downloader, temporary) = streaming(.init(status: 403, chunk: 16, chunks: 1), maxBytes: 1_024)
    do {
      _ = try await downloader.download(from: url, fileID: "f1", fileName: "a")
      XCTFail("expected a failure")
    } catch {
      XCTAssertEqual(error as? LakeFileDownloadError, .http(status: 403))
    }
    XCTAssertEqual(leftovers(in: temporary), [])
  }

  func testStreamingCancelsMidTransferWithoutAPartialFile() async throws {
    let (downloader, temporary) = streaming(.init(chunks: 400, delay: 0.01), maxBytes: 64 * 1_024 * 1_024)
    let url = url
    let download = Task { try await downloader.download(from: url, fileID: "f1", fileName: "a") }
    for _ in 0..<200 where StreamingStub.state.value.sent < 2 {
      try await Task.sleep(for: .milliseconds(10))
    }
    download.cancel()
    do {
      _ = try await download.value
      XCTFail("expected a failure")
    } catch {
      XCTAssertTrue(error is CancellationError, "\(error)")
    }
    try await waitForStop()
    XCTAssertFalse(StreamingStub.state.value.completed)
    XCTAssertLessThan(StreamingStub.state.value.sent, 400)
    XCTAssertEqual(leftovers(in: temporary), [])
  }
}

private final class StubBox<Value: Sendable>: @unchecked Sendable {
  private let lock = NSLock()
  private var stored: Value
  init(_ value: Value) { stored = value }
  var value: Value { lock.withLock { stored } }
  func update(_ change: (inout Value) -> Void) { lock.withLock { change(&stored) } }
}

/// Serves `chunks` chunks of `chunk` bytes one at a time and stops sending once the task is cancelled.
private final class StreamingStub: URLProtocol, @unchecked Sendable {
  struct Plan: Sendable {
    var status = 200
    var headers: [String: String] = [:]
    var chunk = 64 * 1_024
    var chunks = 4
    var delay: TimeInterval = 0.002
    var cacheable = false
  }

  struct State: Sendable {
    var plan = Plan()
    var generation = 0
    var request: URLRequest?
    var sent = 0
    var stopped = false
    /// Set only when the whole body was served; `stopped` is also set by a normal completion.
    var completed = false
  }

  static let state = StubBox(State())

  static func reset(_ plan: Plan) { state.update { $0 = State(plan: plan, generation: $0.generation + 1) } }

  // A load left over from an earlier test must not count toward the current test's state.
  private let stopped = StubBox(false)
  private var generation = 0

  private func record(_ change: (inout State) -> Void) {
    let generation = generation
    Self.state.update { if $0.generation == generation { change(&$0) } }
  }

  override class func canInit(with request: URLRequest) -> Bool { true }
  override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

  override func startLoading() {
    let current = Self.state.value
    generation = current.generation
    let plan = current.plan
    record { $0.request = request }
    let response = HTTPURLResponse(
      url: request.url!, statusCode: plan.status, httpVersion: nil, headerFields: plan.headers)!
    client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: plan.cacheable ? .allowed : .notAllowed)
    DispatchQueue.global().async {
      let chunk = Data(repeating: 0x61, count: plan.chunk)
      for _ in 0..<plan.chunks {
        if self.stopped.value { return }
        self.client?.urlProtocol(self, didLoad: chunk)
        self.record { $0.sent += 1 }
        Thread.sleep(forTimeInterval: plan.delay)
      }
      if self.stopped.value { return }
      self.record { $0.completed = true }
      self.client?.urlProtocolDidFinishLoading(self)
    }
  }

  override func stopLoading() {
    stopped.update { $0 = true }
    record { $0.stopped = true }
  }
}
