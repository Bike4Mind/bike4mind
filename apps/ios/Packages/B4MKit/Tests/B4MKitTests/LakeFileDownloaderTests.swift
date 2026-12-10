import XCTest

@testable import B4MKit

final class RecordingFetch: @unchecked Sendable {
  private let lock = NSLock()
  private var statuses: [Int]
  private(set) var requests: [URLRequest] = []

  init(statuses: [Int]) { self.statuses = statuses }

  func fetch(_ request: URLRequest) async throws -> (Data, URLResponse) {
    let status: Int = lock.withLock {
      requests.append(request)
      return statuses.count > 1 ? statuses.removeFirst() : statuses[0]
    }
    let response = HTTPURLResponse(url: request.url!, statusCode: status, httpVersion: nil, headerFields: nil)!
    return (Data("# hi".utf8), response)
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
