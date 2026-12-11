import Foundation

public enum LakeFileDownloadError: Error, Equatable, Sendable {
  /// The file has no download URL yet (its scan has not finished, or it was blocked).
  case notReady
  case http(status: Int)
  /// The file is larger than `LakeFileDownloader.maxDownloadBytes`.
  case tooLarge
}

/// Fetches a lake file's bytes from its signed URL into a per-file temporary directory.
///
/// Uses a plain session fetch, never `AuthorizedRequester`: the signed URL points at object storage and
/// carries its own authorization, so the app's bearer token must not travel with it.
public struct LakeFileDownloader: Sendable {
  /// Returns the body as a temporary file, so a large file never sits in memory. A body past `maxBytes`
  /// should stop the transfer and throw `LakeFileDownloadError.tooLarge`.
  public typealias Fetch = @Sendable (URLRequest, _ maxBytes: Int) async throws -> (URL, URLResponse)

  /// Files larger than this (200 MB) are refused rather than downloaded.
  public static let maxDownloadBytes = 200 * 1_024 * 1_024

  /// Text and markdown previews decode at most this many bytes (2 MB).
  public static let maxPreviewBytes = 2 * 1_024 * 1_024

  public let directory: URL
  private let maxBytes: Int
  private let fetch: Fetch

  public init(
    directory: URL = FileManager.default.temporaryDirectory.appendingPathComponent("lake-files", isDirectory: true),
    maxBytes: Int = maxDownloadBytes,
    fetch: @escaping Fetch = streamingFetch()
  ) {
    self.directory = directory
    self.maxBytes = maxBytes
    self.fetch = fetch
  }

  /// Downloads `url` to `<directory>/<fileID>/<sanitized fileName>` and returns the local file. `expectedSize`
  /// (the listed size, in bytes) refuses an oversized file before any request is made.
  public func download(from url: URL, fileID: String, fileName: String, expectedSize: Int? = nil) async throws -> URL {
    if let expectedSize, expectedSize > maxBytes { throw LakeFileDownloadError.tooLarge }
    let (temporary, response) = try await fetch(URLRequest(url: url), maxBytes)
    defer { try? FileManager.default.removeItem(at: temporary) }
    if let http = response as? HTTPURLResponse, !(200..<300).contains(http.statusCode) {
      throw LakeFileDownloadError.http(status: http.statusCode)
    }
    let size = (try? FileManager.default.attributesOfItem(atPath: temporary.path)[.size] as? Int) ?? 0
    if size > maxBytes { throw LakeFileDownloadError.tooLarge }
    let destination = folder(for: fileID)
    try FileManager.default.createDirectory(at: destination, withIntermediateDirectories: true)
    let safeID = Self.sanitizedComponent(fileID, fallback: "file")
    let target = destination.appendingPathComponent(Self.sanitizedComponent(fileName, fallback: safeID))
    try? FileManager.default.removeItem(at: target)
    try FileManager.default.moveItem(at: temporary, to: target)
    return target
  }

  /// Streams the body to a file under `temporaryDirectory`, cancelling the transfer as soon as the declared
  /// length or the bytes received pass `maxBytes`, so a mislisted size cannot fill the disk. A non-2xx response
  /// returns with an empty file and its body unread. The body is never stored in the session's `URLCache`, which
  /// `removeFiles` could not clear.
  public static func streamingFetch(
    configuration: URLSessionConfiguration = .default,
    temporaryDirectory: URL = FileManager.default.temporaryDirectory
  ) -> Fetch {
    // Only copied into each download's own session, never mutated.
    nonisolated(unsafe) let configuration = configuration
    return { request, maxBytes in
      let destination = temporaryDirectory.appendingPathComponent(UUID().uuidString)
      return try await CappedDownload(maxBytes: maxBytes, destination: destination)
        .run(request, configuration: configuration)
    }
  }

  /// Deletes everything downloaded for `fileID`.
  public func removeFiles(fileID: String) {
    try? FileManager.default.removeItem(at: folder(for: fileID))
  }

  /// Deletes every other file's download, e.g. one left behind when its viewer went away under a share sheet.
  public func removeFiles(except fileID: String) {
    let keep = folder(for: fileID).lastPathComponent
    let folders = (try? FileManager.default.contentsOfDirectory(at: directory, includingPropertiesForKeys: nil)) ?? []
    for entry in folders where entry.lastPathComponent != keep {
      try? FileManager.default.removeItem(at: entry)
    }
  }

  private func folder(for fileID: String) -> URL {
    directory.appendingPathComponent(Self.sanitizedComponent(fileID, fallback: "file"), isDirectory: true)
  }

  /// A single safe path component: the last path segment, no separators, never `.`/`..` or empty.
  public static func sanitizedComponent(_ name: String, fallback: String) -> String {
    let last = name.split(separator: "/", omittingEmptySubsequences: true).last.map(String.init) ?? ""
    let cleaned = last.replacingOccurrences(of: "\\", with: "_").trimmingCharacters(in: .whitespacesAndNewlines)
    if cleaned.isEmpty || cleaned == "." || cleaned == ".." { return fallback }
    return cleaned
  }

  /// Reads at most `maxPreviewBytes` (plus one, to detect truncation) of a local file and decodes it.
  public static func previewText(contentsOf url: URL) throws -> (text: String, truncated: Bool) {
    let handle = try FileHandle(forReadingFrom: url)
    defer { try? handle.close() }
    return previewText(try handle.read(upToCount: maxPreviewBytes + 1) ?? Data())
  }

  /// Decodes up to `maxPreviewBytes` of `data` as UTF-8, replacing invalid sequences.
  public static func previewText(_ data: Data) -> (text: String, truncated: Bool) {
    let truncated = data.count > maxPreviewBytes
    let slice = truncated ? data.prefix(maxPreviewBytes) : data
    return (String(decoding: slice, as: UTF8.self), truncated)
  }
}

/// One capped data-task download. Its session retains it as delegate until `finishTasksAndInvalidate` lets go.
private final class CappedDownload: NSObject, URLSessionDataDelegate, @unchecked Sendable {
  private let maxBytes: Int
  private let destination: URL
  private let lock = NSLock()
  private var continuation: CheckedContinuation<(URL, URLResponse), Error>?
  private var finished = false
  private var handle: FileHandle?
  private var task: URLSessionDataTask?
  private var response: URLResponse?
  private var received = 0

  init(maxBytes: Int, destination: URL) {
    self.maxBytes = maxBytes
    self.destination = destination
  }

  func run(_ request: URLRequest, configuration: URLSessionConfiguration) async throws -> (URL, URLResponse) {
    try await withTaskCancellationHandler {
      try await withCheckedThrowingContinuation { continuation in
        start(request, configuration: configuration, continuation: continuation)
      }
    } onCancel: {
      finish(.failure(CancellationError()))
    }
  }

  private func start(
    _ request: URLRequest, configuration: URLSessionConfiguration,
    continuation: CheckedContinuation<(URL, URLResponse), Error>
  ) {
    let file: FileHandle
    do {
      guard FileManager.default.createFile(atPath: destination.path, contents: nil) else {
        throw CocoaError(.fileWriteUnknown)
      }
      file = try FileHandle(forWritingTo: destination)
    } catch {
      try? FileManager.default.removeItem(at: destination)
      continuation.resume(throwing: error)
      return
    }
    let session = URLSession(configuration: configuration, delegate: self, delegateQueue: nil)
    let task = session.dataTask(with: request)
    let cancelledFirst: Bool = lock.withLock {
      if finished { return true }
      self.continuation = continuation
      self.handle = file
      self.task = task
      return false
    }
    if cancelledFirst {
      try? file.close()
      try? FileManager.default.removeItem(at: destination)
      session.invalidateAndCancel()
      continuation.resume(throwing: CancellationError())
      return
    }
    task.resume()
    session.finishTasksAndInvalidate()
  }

  /// Resumes the caller exactly once; later calls (e.g. the completion that follows a cancel) are ignored.
  private func finish(_ result: Result<(URL, URLResponse), Error>) {
    let (continuation, file, task):
      (CheckedContinuation<(URL, URLResponse), Error>?, FileHandle?, URLSessionDataTask?) =
        lock.withLock {
          finished = true
          defer {
            self.continuation = nil
            handle = nil
            self.task = nil
          }
          return (self.continuation, handle, self.task)
        }
    guard let continuation else { return }
    try? file?.close()
    switch result {
    case .success(let value):
      continuation.resume(returning: value)
    case .failure(let error):
      task?.cancel()
      try? FileManager.default.removeItem(at: destination)
      continuation.resume(throwing: error)
    }
  }

  func urlSession(
    _ session: URLSession, dataTask: URLSessionDataTask, didReceive response: URLResponse,
    completionHandler: @escaping @Sendable (URLSession.ResponseDisposition) -> Void
  ) {
    if let http = response as? HTTPURLResponse, !(200..<300).contains(http.statusCode) {
      finish(.success((destination, response)))
      completionHandler(.cancel)
    } else if response.expectedContentLength > maxBytes {
      finish(.failure(LakeFileDownloadError.tooLarge))
      completionHandler(.cancel)
    } else {
      lock.withLock { self.response = response }
      completionHandler(.allow)
    }
  }

  func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
    let failure: Error? = lock.withLock {
      guard let handle else { return nil }
      received += data.count
      if received > maxBytes { return LakeFileDownloadError.tooLarge }
      do {
        try handle.write(contentsOf: data)
        return nil
      } catch {
        return error
      }
    }
    if let failure { finish(.failure(failure)) }
  }

  func urlSession(
    _ session: URLSession, dataTask: URLSessionDataTask, willCacheResponse proposedResponse: CachedURLResponse,
    completionHandler: @escaping @Sendable (CachedURLResponse?) -> Void
  ) {
    completionHandler(nil)
  }

  func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
    if let error {
      finish(.failure(error))
    } else if let response = lock.withLock({ self.response }) ?? task.response {
      finish(.success((destination, response)))
    } else {
      finish(.failure(URLError(.badServerResponse)))
    }
  }
}
