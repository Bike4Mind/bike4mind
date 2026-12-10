import Foundation

/// One member file of a data lake, as the lake's file list reports it (no download URL).
public struct LakeFile: Identifiable, Hashable, Sendable {
  public let id: String
  public let fileName: String
  public let mimeType: String
  /// Bytes.
  public let fileSize: Int
  public let createdAt: Date?
  public let moderation: RemoteFileStatus
  /// The lake's indexing state for the file (`not_ingested`, `indexing`, `paused`, `ready`, `failed`); passed
  /// through as sent.
  public let ingestionStatus: String

  public init(
    id: String, fileName: String, mimeType: String, fileSize: Int, createdAt: Date?,
    moderation: RemoteFileStatus, ingestionStatus: String
  ) {
    self.id = id
    self.fileName = fileName
    self.mimeType = mimeType
    self.fileSize = fileSize
    self.createdAt = createdAt
    self.moderation = moderation
    self.ingestionStatus = ingestionStatus
  }

  public var kind: LakeFileKind { LakeFileKind(mimeType: mimeType, fileName: fileName) }
}

/// How the app presents a lake file.
public enum LakeFileKind: String, Sendable, Equatable {
  case markdown, text, image, pdf, other

  /// Decides from the MIME type, falling back to the extension when the type is empty or generic
  /// (uploads often arrive as `application/octet-stream`).
  public init(mimeType: String, fileName: String) {
    let mime =
      mimeType.split(separator: ";").first.map(String.init)?
      .trimmingCharacters(in: .whitespaces).lowercased() ?? ""
    let ext = (fileName as NSString).pathExtension.lowercased()
    switch mime {
    case "text/markdown", "text/x-markdown": self = .markdown
    case "application/pdf": self = .pdf
    case "application/json", "application/xml", "text/csv": self = .text
    // Vector images do not decode as a bitmap, so they go to Quick Look.
    case "image/svg+xml": self = .other
    case _ where mime.hasPrefix("image/"): self = .image
    case _ where mime.hasPrefix("text/"): self = ext == "md" || ext == "markdown" ? .markdown : .text
    case "", "application/octet-stream", "binary/octet-stream": self = Self.fromExtension(ext)
    default: self = .other
    }
  }

  private static func fromExtension(_ ext: String) -> LakeFileKind {
    switch ext {
    case "md", "markdown": .markdown
    case "txt", "json", "csv", "log", "xml", "yaml", "yml": .text
    case "png", "jpg", "jpeg", "gif", "heic", "webp": .image
    case "pdf": .pdf
    default: .other
    }
  }
}

/// A lake file's download state. `url` is a short-lived signed URL, `nil` until the file's scan is clean.
public struct LakeFileDownload: Hashable, Sendable {
  public let fileID: String
  public let fileName: String
  public let mimeType: String
  public let moderation: RemoteFileStatus
  public let url: URL?
  /// When `url` stops working; `nil` whenever `url` is.
  public let expiresAt: Date?

  public init(
    fileID: String, fileName: String, mimeType: String, moderation: RemoteFileStatus, url: URL?, expiresAt: Date?
  ) {
    self.fileID = fileID
    self.fileName = fileName
    self.mimeType = mimeType
    self.moderation = moderation
    self.url = url
    self.expiresAt = expiresAt
  }
}
