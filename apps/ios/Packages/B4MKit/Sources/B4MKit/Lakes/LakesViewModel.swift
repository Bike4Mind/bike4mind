import Foundation
import Observation

/// Drives the Lakes list. Every lake the caller can see is listed, built-in and read-only ones included,
/// so the whole listing is walked up front instead of paged on scroll.
@MainActor
@Observable
public final class LakesViewModel {
  public private(set) var lakes: [LakeSummary] = []
  public private(set) var state: ListLoadState = .idle
  /// The walk stopped at `maxPages` with more lakes still listed, so `lakes` is not the whole set.
  public private(set) var isTruncated = false

  @ObservationIgnored private let api: any LakesAPI
  @ObservationIgnored private let pageSize: Int
  @ObservationIgnored private let maxPages: Int
  @ObservationIgnored private var refreshTask: Task<Void, Never>?

  public init(api: any LakesAPI, pageSize: Int = 100, maxPages: Int = 20) {
    self.api = api
    self.pageSize = pageSize
    self.maxPages = maxPages
  }

  /// The first load. Coming back to a loaded screen keeps what is shown; pull to refresh reloads it.
  public func load() async {
    if case .loaded = state { return }
    await refresh()
  }

  public func refresh() async {
    if let refreshTask { return await refreshTask.value }
    let task = Task { await self.performRefresh() }
    refreshTask = task
    await task.value
  }

  private func performRefresh() async {
    defer { refreshTask = nil }
    if lakes.isEmpty { state = .loading }
    do {
      var pages = PageAccumulator<LakeSummary>()
      var cursor: String?
      var seenCursors = Set<String>()
      var truncated = false
      for index in 0..<maxPages {
        let page = try await api.listLakes(cursor: cursor, limit: pageSize)
        pages.append(page)
        guard let next = page.nextCursor, !page.items.isEmpty, seenCursors.insert(next).inserted else { break }
        if index == maxPages - 1 { truncated = true }
        cursor = next
      }
      lakes = pages.items
      isTruncated = truncated
      state = .loaded
    } catch is CancellationError {
      return
    } catch {
      state = .failed((error as? APIError) ?? .malformedResponse)
    }
  }
}

/// Drives one lake's file list: the first page, then cursor pagination as rows appear.
@MainActor
@Observable
public final class LakeFilesViewModel {
  public let lakeID: String
  public private(set) var files: [LakeFile] = []
  public private(set) var state: ListLoadState = .idle
  public private(set) var isLoadingMore = false
  /// A failed "load more" is reported apart from `state` so rows already shown stay put.
  public private(set) var loadMoreError: APIError?

  @ObservationIgnored private var pages = PageAccumulator<LakeFile>()
  @ObservationIgnored private let api: any LakesAPI
  @ObservationIgnored private let pageSize: Int
  @ObservationIgnored private var refreshTask: Task<Void, Never>?
  @ObservationIgnored private var loadGuard = LoadMoreGuard()

  public init(lakeID: String, api: any LakesAPI, pageSize: Int = 50) {
    self.lakeID = lakeID
    self.api = api
    self.pageSize = pageSize
  }

  public var hasMore: Bool { pages.hasMore }

  /// The first load. Coming back to a loaded screen keeps what is shown; pull to refresh reloads it.
  public func load() async {
    if case .loaded = state { return }
    await refresh()
  }

  public func refresh() async {
    if let refreshTask { return await refreshTask.value }
    let task = Task {
      await self.performRefresh()
      await self.retryDroppedLoadMore()
    }
    refreshTask = task
    await task.value
  }

  private func performRefresh() async {
    defer { refreshTask = nil }
    if files.isEmpty { state = .loading }
    do {
      let page = try await api.listLakeFiles(lakeID: lakeID, cursor: nil, limit: pageSize)
      pages.replace(with: page)
      loadGuard.listReplaced()
      files = pages.items
      loadMoreError = nil
      state = .loaded
    } catch is CancellationError {
      return
    } catch {
      state = .failed((error as? APIError) ?? .malformedResponse)
    }
  }

  /// Call as each row appears; fetches the next page when the row is near the end of what is loaded.
  public func loadMoreIfNeeded(currentItem: LakeFile) async {
    guard let index = files.firstIndex(where: { $0.id == currentItem.id }), index >= files.count - 5 else { return }
    await loadMore()
  }

  public func loadMore() async {
    await performLoadMore()
    await retryDroppedLoadMore()
  }

  private func performLoadMore() async {
    guard let cursor = pages.nextCursor, !isLoadingMore, refreshTask == nil else { return }
    isLoadingMore = true
    defer { isLoadingMore = false }
    let ticket = loadGuard.begin()
    do {
      let page = try await api.listLakeFiles(lakeID: lakeID, cursor: cursor, limit: pageSize)
      guard loadGuard.accept(ticket) else { return }
      pages.append(page)
      files = pages.items
      loadMoreError = nil
    } catch let error where LoadMoreGuard.isCancellation(error) {
      // No error for a cancelled request, but a page a refresh replaced still arms its retry.
      _ = loadGuard.accept(ticket)
    } catch {
      guard loadGuard.accept(ticket) else { return }
      loadMoreError = (error as? APIError) ?? .malformedResponse
    }
  }

  /// Runs the load-more a refresh dropped, once neither that refresh nor a load-more is still running.
  private func retryDroppedLoadMore() async {
    guard refreshTask == nil else { return }
    if Task.isCancelled {
      // SwiftUI cancels a row's .task when the row goes away; a retry run inside it could not fetch.
      if loadGuard.isRetryArmed { Task { await self.retryDroppedLoadMore() } }
      return
    }
    guard loadGuard.takeRetry(), pages.hasMore, !isLoadingMore else { return }
    await loadMore()
  }
}

/// Resolves a lake file's signed download URL for the viewer, refetching it once it is near expiry.
@MainActor
@Observable
public final class LakeFileViewModel {
  public enum Phase: Equatable, Sendable {
    case loading
    /// Not downloadable yet: the scan has not finished.
    case processing
    /// The scan refused the file; it will never be downloadable.
    case blocked
    /// Uploaded before scanning existed and never scanned; the server signs no URL for it, so retrying cannot help.
    case unscanned
    case ready(kind: LakeFileKind, url: URL)
    case failed(APIError)
  }

  /// A cached URL is reused only while it has at least this long left, so a download started now can finish.
  public static let expiryMargin: TimeInterval = 30

  public let lakeID: String
  public let file: LakeFile
  public private(set) var phase: Phase = .loading

  @ObservationIgnored private let api: any LakesAPI
  @ObservationIgnored private let now: @Sendable () -> Date
  @ObservationIgnored private var cached: LakeFileDownload?

  public init(lakeID: String, file: LakeFile, api: any LakesAPI, now: @escaping @Sendable () -> Date = Date.init) {
    self.lakeID = lakeID
    self.file = file
    self.api = api
    self.now = now
  }

  public func load() async {
    if case .ready = phase {} else { phase = .loading }
    do {
      guard let url = try await resolveURL() else {
        switch cached?.moderation {
        case .blocked: phase = .blocked
        case .unscanned: phase = .unscanned
        default: phase = .processing
        }
        return
      }
      phase = .ready(kind: file.kind, url: url)
    } catch is CancellationError {
      return
    } catch {
      phase = .failed((error as? APIError) ?? .malformedResponse)
    }
  }

  /// The signed URL, from cache while it is comfortably unexpired, else freshly fetched. `nil` while the
  /// file is not downloadable.
  public func resolveURL() async throws -> URL? {
    if let cached, let url = cached.url, let expiresAt = cached.expiresAt,
      expiresAt > now().addingTimeInterval(Self.expiryMargin)
    {
      return url
    }
    let download = try await api.fileDownload(lakeID: lakeID, fileID: file.id)
    cached = download
    return download.url
  }

  /// Downloads the file locally. A refused signed URL (403, typically expired) is refetched once before failing.
  public func downloadFile(using downloader: LakeFileDownloader) async throws -> URL {
    guard let url = try await resolveURL() else { throw LakeFileDownloadError.notReady }
    do {
      return try await downloader.download(
        from: url, fileID: file.id, fileName: file.fileName, expectedSize: file.fileSize)
    } catch LakeFileDownloadError.http(status: 403) {
      cached = nil
      guard let fresh = try await resolveURL() else { throw LakeFileDownloadError.notReady }
      return try await downloader.download(
        from: fresh, fileID: file.id, fileName: file.fileName, expectedSize: file.fileSize)
    }
  }

  /// Drops the cached URL (e.g. the signed URL was refused) and loads again.
  public func refreshURL() async {
    cached = nil
    await load()
  }
}
