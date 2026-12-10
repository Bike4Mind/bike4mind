import Foundation

public enum LakeFileDownloadError: Error, Equatable, Sendable {
  /// The file has no download URL yet (its scan has not finished, or it was blocked).
  case notReady
  case http(status: Int)
}

/// Fetches a lake file's bytes from its signed URL into a per-file temporary directory.
///
/// Uses a plain session fetch, never `AuthorizedRequester`: the signed URL points at object storage and
/// carries its own authorization, so the app's bearer token must not travel with it.
public struct LakeFileDownloader: Sendable {
  public typealias Fetch = @Sendable (URLRequest) async throws -> (Data, URLResponse)

  /// Text and markdown previews decode at most this many bytes (2 MB).
  public static let maxPreviewBytes = 2 * 1_024 * 1_024

  public let directory: URL
  private let fetch: Fetch

  public init(
    directory: URL = FileManager.default.temporaryDirectory.appendingPathComponent("lake-files", isDirectory: true),
    fetch: @escaping Fetch = { try await URLSession.shared.data(for: $0) }
  ) {
    self.directory = directory
    self.fetch = fetch
  }

  /// Downloads `url` to `<directory>/<fileID>/<sanitized fileName>` and returns the local file.
  public func download(from url: URL, fileID: String, fileName: String) async throws -> URL {
    let (data, response) = try await fetch(URLRequest(url: url))
    if let http = response as? HTTPURLResponse, !(200..<300).contains(http.statusCode) {
      throw LakeFileDownloadError.http(status: http.statusCode)
    }
    let folder = directory.appendingPathComponent(Self.sanitizedComponent(fileID, fallback: "file"), isDirectory: true)
    try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
    let target = folder.appendingPathComponent(Self.sanitizedComponent(fileName, fallback: fileID))
    try data.write(to: target, options: .atomic)
    return target
  }

  /// Deletes everything downloaded for `fileID`.
  public func removeFiles(fileID: String) {
    let folder = directory.appendingPathComponent(Self.sanitizedComponent(fileID, fallback: "file"), isDirectory: true)
    try? FileManager.default.removeItem(at: folder)
  }

  /// A single safe path component: the last path segment, no separators, never `.`/`..` or empty.
  public static func sanitizedComponent(_ name: String, fallback: String) -> String {
    let last = name.split(separator: "/", omittingEmptySubsequences: true).last.map(String.init) ?? ""
    let cleaned = last.replacingOccurrences(of: "\\", with: "_").trimmingCharacters(in: .whitespacesAndNewlines)
    if cleaned.isEmpty || cleaned == "." || cleaned == ".." { return fallback }
    return cleaned
  }

  /// Decodes up to `maxPreviewBytes` of `data` as UTF-8, replacing invalid sequences.
  public static func previewText(_ data: Data) -> (text: String, truncated: Bool) {
    let truncated = data.count > maxPreviewBytes
    let slice = truncated ? data.prefix(maxPreviewBytes) : data
    return (String(decoding: slice, as: UTF8.self), truncated)
  }
}
