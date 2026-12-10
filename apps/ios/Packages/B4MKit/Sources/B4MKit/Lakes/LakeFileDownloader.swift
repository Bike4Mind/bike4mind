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
  /// Returns the body as a temporary file, so a large file never sits in memory.
  public typealias Fetch = @Sendable (URLRequest) async throws -> (URL, URLResponse)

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
    fetch: @escaping Fetch = { try await URLSession.shared.download(for: $0) }
  ) {
    self.directory = directory
    self.maxBytes = maxBytes
    self.fetch = fetch
  }

  /// Downloads `url` to `<directory>/<fileID>/<sanitized fileName>` and returns the local file. `expectedSize`
  /// (the listed size, in bytes) refuses an oversized file before any request is made.
  public func download(from url: URL, fileID: String, fileName: String, expectedSize: Int? = nil) async throws -> URL {
    if let expectedSize, expectedSize > maxBytes { throw LakeFileDownloadError.tooLarge }
    let (temporary, response) = try await fetch(URLRequest(url: url))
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
