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

  func fetch(_ request: URLRequest) async throws -> (URL, URLResponse) {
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
}
