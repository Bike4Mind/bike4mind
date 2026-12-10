import XCTest

@testable import B4MKit

private actor FakeLakes: LakesAPI {
  var lakePages: [String?: Page<LakeSummary>] = [:]
  var filePages: [String?: Page<LakeFile>] = [:]
  var downloads: [LakeFileDownload] = []
  var failure: APIError?
  private(set) var lakeCursors: [String?] = []
  private(set) var fileCursors: [String?] = []
  private(set) var downloadCalls = 0
  private var heldCursor: String?
  private var release: CheckedContinuation<Void, Never>?

  func setLakePages(_ pages: [String?: Page<LakeSummary>]) { lakePages = pages }
  func setFilePages(_ pages: [String?: Page<LakeFile>]) { filePages = pages }
  func setDownloads(_ downloads: [LakeFileDownload]) { self.downloads = downloads }
  func setFailure(_ failure: APIError?) { self.failure = failure }
  func hold(cursor: String) { heldCursor = cursor }
  func releaseHeld() {
    release?.resume()
    release = nil
  }

  func listLakes(cursor: String?, limit: Int) async throws -> Page<LakeSummary> {
    lakeCursors.append(cursor)
    if let failure { throw failure }
    return lakePages[cursor] ?? Page(items: [], nextCursor: nil)
  }

  func lake(id: String) async throws -> LakeSummary {
    if let failure { throw failure }
    return LakeSummary(id: id, name: id, fileCount: 0, isBuiltIn: false)
  }

  func listLakeFiles(lakeID: String, cursor: String?, limit: Int) async throws -> Page<LakeFile> {
    fileCursors.append(cursor)
    if let cursor, cursor == heldCursor {
      heldCursor = nil
      await withCheckedContinuation { release = $0 }
    }
    // Mirrors AuthorizedRequester, which maps a cancelled URLSession request to `.offline`.
    if Task.isCancelled { throw APIError.offline }
    if let failure { throw failure }
    return filePages[cursor] ?? Page(items: [], nextCursor: nil)
  }

  func fileDownload(lakeID: String, fileID: String) async throws -> LakeFileDownload {
    downloadCalls += 1
    if let failure { throw failure }
    return downloads.count > 1 ? downloads.removeFirst() : downloads[0]
  }
}

private func lake(_ id: String, builtIn: Bool = false, canManage: Bool = true) -> LakeSummary {
  LakeSummary(id: id, name: id, fileCount: 1, isBuiltIn: builtIn, canManage: canManage)
}

private func file(_ id: String, mime: String = "text/plain", name: String = "a.txt") -> LakeFile {
  LakeFile(
    id: id, fileName: name, mimeType: mime, fileSize: 1, createdAt: nil, moderation: .clean, ingestionStatus: "ready")
}

private final class Clock: @unchecked Sendable {
  var date = Date(timeIntervalSince1970: 1_000_000)
}

@MainActor
final class LakesViewModelTests: XCTestCase {
  func testWalksEveryPageKeepingBuiltInAndReadOnlyLakes() async {
    let api = FakeLakes()
    await api.setLakePages([
      nil: Page(items: [lake("a")], nextCursor: "c1"),
      "c1": Page(items: [lake("b", builtIn: true, canManage: false)], nextCursor: "c2"),
      "c2": Page(items: [lake("c", canManage: false)], nextCursor: nil),
    ])
    let model = LakesViewModel(api: api)
    await model.load()
    XCTAssertEqual(model.lakes.map(\.id), ["a", "b", "c"])
    XCTAssertEqual(model.state, .loaded)
    let cursors = await api.lakeCursors
    XCTAssertEqual(cursors, [nil, "c1", "c2"])
  }

  func testStopsOnAnEmptyPage() async {
    let api = FakeLakes()
    await api.setLakePages([
      nil: Page(items: [lake("a")], nextCursor: "c1"),
      "c1": Page(items: [], nextCursor: "c2"),
      "c2": Page(items: [lake("never")], nextCursor: nil),
    ])
    let model = LakesViewModel(api: api)
    await model.load()
    XCTAssertEqual(model.lakes.map(\.id), ["a"])
    let cursors = await api.lakeCursors
    XCTAssertEqual(cursors, [nil, "c1"])
  }

  func testStopsOnARepeatedCursorAndAtThePageCap() async {
    let api = FakeLakes()
    await api.setLakePages([
      nil: Page(items: [lake("a")], nextCursor: "c1"),
      "c1": Page(items: [lake("b")], nextCursor: "c1"),
    ])
    let model = LakesViewModel(api: api)
    await model.load()
    XCTAssertEqual(model.lakes.map(\.id), ["a", "b"])
    let cursors = await api.lakeCursors
    XCTAssertEqual(cursors, [nil, "c1"])

    let capped = FakeLakes()
    await capped.setLakePages([
      nil: Page(items: [lake("a")], nextCursor: "c1"), "c1": Page(items: [lake("b")], nextCursor: "c2"),
      "c2": Page(items: [lake("c")], nextCursor: "c3"),
    ])
    let cappedModel = LakesViewModel(api: capped, maxPages: 2)
    await cappedModel.load()
    XCTAssertEqual(cappedModel.lakes.map(\.id), ["a", "b"])
    XCTAssertTrue(cappedModel.isTruncated)
    XCTAssertFalse(model.isTruncated)
  }

  func testReturningToALoadedListKeepsItsPages() async {
    let api = FakeLakes()
    await api.setFilePages([
      nil: Page(items: [file("1")], nextCursor: "c1"), "c1": Page(items: [file("2")], nextCursor: nil),
    ])
    let model = LakeFilesViewModel(lakeID: "l1", api: api)
    await model.load()
    await model.loadMore()
    await model.load()
    XCTAssertEqual(model.files.map(\.id), ["1", "2"])
    await model.refresh()
    XCTAssertEqual(model.files.map(\.id), ["1"])
    let cursors = await api.fileCursors
    XCTAssertEqual(cursors, [nil, "c1", nil])

    let lakesAPI = FakeLakes()
    await lakesAPI.setLakePages([nil: Page(items: [lake("a")], nextCursor: nil)])
    let lakes = LakesViewModel(api: lakesAPI)
    await lakes.load()
    await lakes.load()
    let lakeCursors = await lakesAPI.lakeCursors
    XCTAssertEqual(lakeCursors, [nil])
  }

  func testForbiddenIsReported() async {
    let api = FakeLakes()
    await api.setFailure(.forbidden)
    let model = LakesViewModel(api: api)
    await model.load()
    XCTAssertEqual(model.state, .failed(.forbidden))
  }

  func testFilePagingAppendsAndDedupes() async {
    let api = FakeLakes()
    await api.setFilePages([
      nil: Page(items: [file("1"), file("2")], nextCursor: "c1"),
      "c1": Page(items: [file("2"), file("3")], nextCursor: nil),
    ])
    let model = LakeFilesViewModel(lakeID: "l1", api: api)
    await model.load()
    XCTAssertTrue(model.hasMore)
    await model.loadMoreIfNeeded(currentItem: file("2"))
    XCTAssertEqual(model.files.map(\.id), ["1", "2", "3"])
    XCTAssertFalse(model.hasMore)
    await model.loadMore()
    let cursors = await api.fileCursors
    XCTAssertEqual(cursors, [nil, "c1"])
  }

  func testALoadMoreInFlightDuringARefreshIsDroppedAndTheNextPageLoadsOnItsOwn() async {
    let api = FakeLakes()
    await api.setFilePages([
      nil: Page(items: [file("1")], nextCursor: "c1"), "c1": Page(items: [file("2")], nextCursor: "c2"),
    ])
    let model = LakeFilesViewModel(lakeID: "l1", api: api)
    await model.load()
    await api.hold(cursor: "c1")
    let loadMore = Task { await model.loadMore() }
    while await api.fileCursors.count < 2 { await Task.yield() }

    await api.setFilePages([
      nil: Page(items: [file("9")], nextCursor: "r1"), "r1": Page(items: [file("10")], nextCursor: nil),
    ])
    await model.refresh()
    XCTAssertEqual(model.files.map(\.id), ["9"])
    await api.releaseHeld()
    await loadMore.value

    XCTAssertEqual(model.files.map(\.id), ["9", "10"])
    XCTAssertFalse(model.hasMore)
    XCTAssertNil(model.loadMoreError)
    let cursors = await api.fileCursors
    XCTAssertEqual(cursors, [nil, "c1", nil, "r1"])
  }

  func testACancelledLoadMoreDroppedByARefreshRetriesOutsideItsTaskWithoutAnOfflineError() async {
    let api = FakeLakes()
    await api.setFilePages([
      nil: Page(items: [file("1")], nextCursor: "c1"), "c1": Page(items: [file("2")], nextCursor: nil),
    ])
    let model = LakeFilesViewModel(lakeID: "l1", api: api)
    await model.load()
    await api.hold(cursor: "c1")
    let loadMore = Task { await model.loadMore() }
    while await api.fileCursors.count < 2 { await Task.yield() }

    await api.setFilePages([
      nil: Page(items: [file("9")], nextCursor: "r1"), "r1": Page(items: [file("10")], nextCursor: nil),
    ])
    await model.refresh()
    loadMore.cancel()
    await api.releaseHeld()
    await loadMore.value

    await waitUntil("retried page") { await model.files.map(\.id) == ["9", "10"] }
    XCTAssertNil(model.loadMoreError)
    let cursors = await api.fileCursors
    XCTAssertEqual(cursors, [nil, "c1", nil, "r1"])
  }

  func testACancelledLoadMoreReportsNoOfflineError() async {
    let api = FakeLakes()
    await api.setFilePages([
      nil: Page(items: [file("1")], nextCursor: "c1"), "c1": Page(items: [file("2")], nextCursor: nil),
    ])
    let model = LakeFilesViewModel(lakeID: "l1", api: api)
    await model.load()
    await api.hold(cursor: "c1")
    let loadMore = Task { await model.loadMore() }
    while await api.fileCursors.count < 2 { await Task.yield() }
    loadMore.cancel()
    await api.releaseHeld()
    await loadMore.value

    XCTAssertNil(model.loadMoreError)
    XCTAssertEqual(model.files.map(\.id), ["1"])
  }

  func testAFailedRefreshKeepsTheLoadMoreThatWasInFlight() async {
    let api = FakeLakes()
    await api.setFilePages([
      nil: Page(items: [file("1")], nextCursor: "c1"), "c1": Page(items: [file("2")], nextCursor: nil),
    ])
    let model = LakeFilesViewModel(lakeID: "l1", api: api)
    await model.load()
    await api.hold(cursor: "c1")
    let loadMore = Task { await model.loadMore() }
    while await api.fileCursors.count < 2 { await Task.yield() }

    await api.setFailure(.server(status: 500))
    await model.refresh()
    await api.setFailure(nil)
    await api.releaseHeld()
    await loadMore.value

    XCTAssertEqual(model.files.map(\.id), ["1", "2"])
    let cursors = await api.fileCursors
    XCTAssertEqual(cursors, [nil, "c1", nil])
  }

  func testARetryDroppedByASecondRefreshRetriesOncePerRefresh() async {
    let api = FakeLakes()
    await api.setFilePages([
      nil: Page(items: [file("1")], nextCursor: "c1"), "c1": Page(items: [file("2")], nextCursor: nil),
    ])
    let model = LakeFilesViewModel(lakeID: "l1", api: api)
    await model.load()
    await api.hold(cursor: "c1")
    let loadMore = Task { await model.loadMore() }
    while await api.fileCursors.count < 2 { await Task.yield() }

    await api.setFilePages([
      nil: Page(items: [file("9")], nextCursor: "r1"), "r1": Page(items: [file("10")], nextCursor: nil),
    ])
    await model.refresh()
    await api.hold(cursor: "r1")
    await api.releaseHeld()
    while await api.fileCursors.count < 4 { await Task.yield() }

    await api.setFilePages([
      nil: Page(items: [file("20")], nextCursor: "s1"), "s1": Page(items: [file("21")], nextCursor: nil),
    ])
    await model.refresh()
    await api.releaseHeld()
    await loadMore.value

    XCTAssertEqual(model.files.map(\.id), ["20", "21"])
    let cursors = await api.fileCursors
    XCTAssertEqual(cursors, [nil, "c1", nil, "r1", nil, "s1"])
  }

  func testAFailedRetryReportsTheErrorAndStops() async {
    let api = FakeLakes()
    await api.setFilePages([
      nil: Page(items: [file("1")], nextCursor: "c1"), "c1": Page(items: [file("2")], nextCursor: nil),
    ])
    let model = LakeFilesViewModel(lakeID: "l1", api: api)
    await model.load()
    await api.hold(cursor: "c1")
    let loadMore = Task { await model.loadMore() }
    while await api.fileCursors.count < 2 { await Task.yield() }

    await api.setFilePages([nil: Page(items: [file("9")], nextCursor: "r1")])
    await model.refresh()
    await api.setFailure(.server(status: 500))
    await api.releaseHeld()
    await loadMore.value

    XCTAssertEqual(model.files.map(\.id), ["9"])
    XCTAssertEqual(model.loadMoreError, .server(status: 500))
    let cursors = await api.fileCursors
    XCTAssertEqual(cursors, [nil, "c1", nil, "r1"])
  }

  func testFileLoadMoreFailureKeepsRows() async {
    let api = FakeLakes()
    await api.setFilePages([nil: Page(items: [file("1")], nextCursor: "c1")])
    let model = LakeFilesViewModel(lakeID: "l1", api: api)
    await model.load()
    await api.setFailure(.server(status: 500))
    await model.loadMore()
    XCTAssertEqual(model.files.map(\.id), ["1"])
    XCTAssertEqual(model.loadMoreError, .server(status: 500))
    XCTAssertEqual(model.state, .loaded)
  }

  private func download(url: String?, expiresAt: Date?, moderation: RemoteFileStatus = .clean) -> LakeFileDownload {
    LakeFileDownload(
      fileID: "f1", fileName: "a.png", mimeType: "image/png", moderation: moderation,
      url: url.flatMap(URL.init(string:)), expiresAt: expiresAt)
  }

  func testCachedURLIsReusedUntilNearExpiry() async throws {
    let clock = Clock()
    let api = FakeLakes()
    await api.setDownloads([
      download(url: "https://x.test/1", expiresAt: clock.date.addingTimeInterval(300)),
      download(url: "https://x.test/2", expiresAt: clock.date.addingTimeInterval(900)),
    ])
    let model = LakeFileViewModel(
      lakeID: "l1", file: file("f1", mime: "image/png", name: "a.png"), api: api, now: { clock.date })
    await model.load()
    XCTAssertEqual(model.phase, .ready(kind: .image, url: URL(string: "https://x.test/1")!))
    _ = try await model.resolveURL()
    var calls = await api.downloadCalls
    XCTAssertEqual(calls, 1)

    clock.date = clock.date.addingTimeInterval(200)
    _ = try await model.resolveURL()
    calls = await api.downloadCalls
    XCTAssertEqual(calls, 1)

    clock.date = clock.date.addingTimeInterval(80)
    let refreshed = try await model.resolveURL()
    XCTAssertEqual(refreshed?.absoluteString, "https://x.test/2")
    calls = await api.downloadCalls
    XCTAssertEqual(calls, 2)
  }

  func testURLWithoutExpiryIsNeverCached() async throws {
    let api = FakeLakes()
    await api.setDownloads([download(url: "https://x.test/1", expiresAt: nil)])
    let model = LakeFileViewModel(lakeID: "l1", file: file("f1"), api: api)
    _ = try await model.resolveURL()
    _ = try await model.resolveURL()
    let calls = await api.downloadCalls
    XCTAssertEqual(calls, 2)
  }

  func testNoURLIsProcessingAndBlockedIsBlocked() async {
    let api = FakeLakes()
    await api.setDownloads([
      download(url: nil, expiresAt: nil, moderation: .scanning),
      download(url: nil, expiresAt: nil, moderation: .blocked),
    ])
    let model = LakeFileViewModel(lakeID: "l1", file: file("f1"), api: api)
    await model.load()
    XCTAssertEqual(model.phase, .processing)
    await model.refreshURL()
    XCTAssertEqual(model.phase, .blocked)
  }

  func testAnUnscannedFileWithoutAURLIsUnscannedNotProcessing() async {
    let api = FakeLakes()
    await api.setDownloads([download(url: nil, expiresAt: nil, moderation: .unscanned)])
    let model = LakeFileViewModel(lakeID: "l1", file: file("f1"), api: api)
    await model.load()
    XCTAssertEqual(model.phase, .unscanned)
  }

  func testDownloadRefetchesARefusedURLOnce() async throws {
    let api = FakeLakes()
    await api.setDownloads([
      download(url: "https://x.test/1", expiresAt: Date().addingTimeInterval(900)),
      download(url: "https://x.test/2", expiresAt: Date().addingTimeInterval(900)),
    ])
    let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: directory) }
    let recorder = RecordingFetch(statuses: [403, 200])
    let model = LakeFileViewModel(lakeID: "l1", file: file("f1"), api: api)

    _ = try await model.downloadFile(using: LakeFileDownloader(directory: directory, fetch: recorder.fetch))

    XCTAssertEqual(recorder.requests.map(\.url?.absoluteString), ["https://x.test/1", "https://x.test/2"])
    let calls = await api.downloadCalls
    XCTAssertEqual(calls, 2)
  }

  func testDownloadFailsAfterASecondRefusal() async {
    let api = FakeLakes()
    await api.setDownloads([download(url: "https://x.test/1", expiresAt: Date().addingTimeInterval(900))])
    let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    let recorder = RecordingFetch(statuses: [403])
    let model = LakeFileViewModel(lakeID: "l1", file: file("f1"), api: api)

    do {
      _ = try await model.downloadFile(using: LakeFileDownloader(directory: directory, fetch: recorder.fetch))
      XCTFail("expected a failure")
    } catch {
      XCTAssertEqual(error as? LakeFileDownloadError, .http(status: 403))
    }
    XCTAssertEqual(recorder.requests.count, 2)
  }

  func testDownloadOfAnUnscannedFileIsNotReady() async {
    let api = FakeLakes()
    await api.setDownloads([download(url: nil, expiresAt: nil, moderation: .unscanned)])
    let model = LakeFileViewModel(lakeID: "l1", file: file("f1"), api: api)
    do {
      _ = try await model.downloadFile(using: LakeFileDownloader(fetch: RecordingFetch(statuses: [200]).fetch))
      XCTFail("expected a failure")
    } catch {
      XCTAssertEqual(error as? LakeFileDownloadError, .notReady)
    }
  }
}
