#if DEBUG
  import B4MKit
  import Foundation

  /// Canned lakes for `B4M_UI_FIXTURES=1`: an owned lake with one file per viewer path, a built-in lake and an
  /// empty one. Downloads resolve to files written under the temporary directory, so the viewer works offline.
  struct FixtureLakesAPI: LakesAPI {
    private static let now = Date()

    private static let lakes: [LakeSummary] = [
      LakeSummary(id: "fixture-lake-notes", name: "Research notes", fileCount: 4, isBuiltIn: false),
      LakeSummary(id: "fixture-lake-builtin", name: "Product docs", fileCount: 1, isBuiltIn: true, canManage: false),
      LakeSummary(id: "fixture-lake-empty", name: "Empty lake", fileCount: 0, isBuiltIn: false),
    ]

    private static let files: [String: [LakeFile]] = [
      "fixture-lake-notes": [
        file("fixture-file-md", "Roadmap.md", "text/markdown", minutesAgo: 12),
        file("fixture-file-txt", "notes.txt", "text/plain", minutesAgo: 90),
        file("fixture-file-pending", "Scan.pdf", "application/pdf", minutesAgo: 2, moderation: .pending),
        file("fixture-file-blocked", "archive.zip", "application/zip", minutesAgo: 600, moderation: .blocked),
      ],
      "fixture-lake-builtin": [
        file("fixture-file-guide", "Getting started.md", "text/markdown", minutesAgo: 60 * 24 * 3)
      ],
    ]

    private static let contents: [String: String] = [
      "fixture-file-md": "# Roadmap\n\n- Ship the lake browser\n- **Bold** and `code` render\n",
      "fixture-file-txt": "Plain text notes.\nSecond line.\n",
      "fixture-file-guide": "# Getting started\n\nRead-only built-in lake content.\n",
    ]

    private static func file(
      _ id: String, _ name: String, _ mime: String, minutesAgo: Double, moderation: RemoteFileStatus = .clean
    ) -> LakeFile {
      LakeFile(
        id: id, fileName: name, mimeType: mime, fileSize: 1_024 * (id.count + 3),
        createdAt: now.addingTimeInterval(-minutesAgo * 60), moderation: moderation, ingestionStatus: "ready")
    }

    func listLakes(cursor: String?, limit: Int) async throws -> Page<LakeSummary> {
      Page(items: Self.lakes, nextCursor: nil)
    }

    func lake(id: String) async throws -> LakeSummary {
      guard let lake = Self.lakes.first(where: { $0.id == id }) else { throw APIError.notFound }
      return lake
    }

    func listLakeFiles(lakeID: String, cursor: String?, limit: Int) async throws -> Page<LakeFile> {
      guard Self.lakes.contains(where: { $0.id == lakeID }) else { throw APIError.notFound }
      return try await FixtureServices.page(Self.files[lakeID] ?? [], cursor: cursor)
    }

    func fileDownload(lakeID: String, fileID: String) async throws -> LakeFileDownload {
      guard let file = Self.files[lakeID]?.first(where: { $0.id == fileID }) else { throw APIError.notFound }
      var url: URL?
      if file.moderation == .clean, let text = Self.contents[fileID] {
        let target = FileManager.default.temporaryDirectory.appendingPathComponent("fixture-lake-\(fileID).txt")
        try Data(text.utf8).write(to: target)
        url = target
      }
      return LakeFileDownload(
        fileID: file.id, fileName: file.fileName, mimeType: file.mimeType, moderation: file.moderation, url: url,
        expiresAt: url == nil ? nil : Date().addingTimeInterval(3_600))
    }
  }
#endif
