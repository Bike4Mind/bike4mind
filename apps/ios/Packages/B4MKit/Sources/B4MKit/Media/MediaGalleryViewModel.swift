import Foundation
import Observation

/// Drives the Studio gallery: a newest-first grid of generated files, filterable by kind, paged by number.
@MainActor
@Observable
public final class MediaGalleryViewModel {
  public private(set) var items: [MediaItem] = []
  public private(set) var state: ListLoadState = .idle
  public private(set) var isLoadingMore = false
  public private(set) var loadMoreError: APIError?
  public private(set) var kind: MediaKind?

  @ObservationIgnored private let api: any MediaAPI
  @ObservationIgnored private let firstPages: MediaFirstPageStore
  @ObservationIgnored private var pageSize: Int { firstPages.pageSize }
  @ObservationIgnored private let onLatestImage: (@Sendable (MediaItem) async -> Void)?
  @ObservationIgnored private var nextPage = 1
  @ObservationIgnored private var hasMore = false
  @ObservationIgnored private var isRefreshing = false
  /// Bumped on every filter change so a slow response for the old filter cannot overwrite the new one.
  @ObservationIgnored private var generation = 0
  @ObservationIgnored private var loadGuard = LoadMoreGuard()

  /// - Parameter onLatestImage: told about the newest image whenever a refresh lands its first page;
  ///   the app uses it to keep the "Latest generation" widget current.
  /// - Parameter firstPages: the shared page-1 source; defaults to a private in-memory one.
  public init(
    api: any MediaAPI, firstPages: MediaFirstPageStore? = nil, pageSize: Int = 30,
    onLatestImage: (@Sendable (MediaItem) async -> Void)? = nil
  ) {
    self.api = api
    self.firstPages = firstPages ?? MediaFirstPageStore(api: api, pageSize: pageSize)
    self.onLatestImage = onLatestImage
  }

  public var canLoadMore: Bool { hasMore && !isLoadingMore && !isRefreshing }

  public func load() async {
    guard state == .idle else { return }
    await seed()
    await refresh()
  }

  /// Shows the last page 1 seen for this filter while the network answers.
  private func seed() async {
    let requested = generation
    guard items.isEmpty, let page = await firstPages.seeded(kind: kind) else { return }
    guard requested == generation, items.isEmpty else { return }
    apply(page)
  }

  private func apply(_ page: MediaPage) {
    items = page.items
    hasMore = page.hasMore
    nextPage = 2
    loadGuard.listReplaced()
    loadMoreError = nil
    state = .loaded
  }

  public func select(kind: MediaKind?) async {
    guard kind != self.kind else { return }
    self.kind = kind
    generation += 1
    loadGuard.listReplaced()
    items = []
    hasMore = false
    nextPage = 1
    state = .idle
    isRefreshing = false
    await seed()
    await refresh()
  }

  public func refresh() async {
    await performRefresh()
    await retryDroppedLoadMore()
  }

  private func performRefresh() async {
    guard !isRefreshing else { return }
    isRefreshing = true
    let requested = generation
    defer { if requested == generation { isRefreshing = false } }

    if items.isEmpty { state = .loading }
    do {
      let page = try await firstPages.refresh(kind: kind)
      guard requested == generation else { return }
      apply(page)
      if kind == nil || kind == .image, let latest = page.items.first(where: { $0.kind == .image }) {
        await onLatestImage?(latest)
      }
    } catch {
      guard requested == generation else { return }
      state = .failed((error as? APIError) ?? .malformedResponse)
    }
  }

  /// Call as each cell appears; fetches the next page when the cell is near the end of what is loaded.
  public func loadMoreIfNeeded(currentItem: MediaItem) async {
    guard let index = items.firstIndex(where: { $0.id == currentItem.id }), index >= items.count - 6 else { return }
    await loadMore()
  }

  public func loadMore() async {
    await performLoadMore()
    await retryDroppedLoadMore()
  }

  private func performLoadMore() async {
    guard canLoadMore else { return }
    isLoadingMore = true
    defer { isLoadingMore = false }
    let ticket = loadGuard.begin()
    do {
      let page = try await api.listMedia(kind: kind, page: nextPage, limit: pageSize)
      guard loadGuard.accept(ticket) else { return }
      let known = Set(items.map(\.id))
      items += page.items.filter { !known.contains($0.id) }
      hasMore = page.hasMore
      nextPage += 1
      loadMoreError = nil
    } catch let error where LoadMoreGuard.isCancellation(error) {
      // No error for a cancelled request, but a page a refresh replaced still arms its retry.
      _ = loadGuard.accept(ticket)
    } catch {
      guard loadGuard.accept(ticket) else { return }
      loadMoreError = (error as? APIError) ?? .malformedResponse
    }
  }

  /// Runs the load-more a refresh or filter change dropped, once neither a refresh nor a load-more is running.
  private func retryDroppedLoadMore() async {
    guard !isRefreshing else { return }
    if Task.isCancelled {
      // SwiftUI cancels a row's .task when the row goes away; a retry run inside it could not fetch.
      if loadGuard.isRetryArmed { Task { await self.retryDroppedLoadMore() } }
      return
    }
    guard loadGuard.takeRetry(), canLoadMore else { return }
    await loadMore()
  }
}

/// One item on screen. Owns the "presigned URLs are short-lived" policy: refetch the detail before
/// playback when the URL is near expiry, and once more when playback fails, never in a loop.
@MainActor
@Observable
public final class MediaDetailViewModel {
  public enum State: Equatable, Sendable {
    case ready
    case refreshing
    case failed(APIError)
  }

  public private(set) var item: MediaItem
  public private(set) var state: State = .ready

  /// A failed playback triggers at most this many refetches in a row; `playbackSucceeded()` resets the count.
  public static let maxConsecutiveRefreshes = 2

  @ObservationIgnored private let api: any MediaAPI
  @ObservationIgnored private let now: @Sendable () -> Date
  @ObservationIgnored private var consecutiveRefreshes = 0

  public init(item: MediaItem, api: any MediaAPI, now: @escaping @Sendable () -> Date = Date.init) {
    self.item = item
    self.api = api
    self.now = now
  }

  /// Fetches a fresh URL when the one in hand is missing or about to lapse.
  public func prepare() async {
    guard !item.isURLUsable(at: now()) else { return }
    await refetch()
  }

  /// The loader or player could not use the URL. Returns whether a fresh URL was fetched (so the caller
  /// should retry once); `false` means retries are exhausted or the refetch failed.
  @discardableResult
  public func playbackFailed() async -> Bool {
    guard consecutiveRefreshes < Self.maxConsecutiveRefreshes else {
      state = .failed(.malformedResponse)
      return false
    }
    consecutiveRefreshes += 1
    await refetch()
    return state == .ready
  }

  public func playbackSucceeded() {
    consecutiveRefreshes = 0
  }

  /// The user asked to try again after a failure: a fresh budget and a fresh URL.
  public func retry() async {
    consecutiveRefreshes = 0
    await refetch()
  }

  private func refetch() async {
    state = .refreshing
    do {
      item = try await api.media(id: item.id)
      state = item.url == nil ? .failed(.notFound) : .ready
    } catch {
      state = .failed((error as? APIError) ?? .malformedResponse)
    }
  }
}
