import Foundation
import Observation

/// Drives the Artifacts list: the feature gate, the first page, and cursor pagination.
@MainActor
@Observable
public final class ArtifactsViewModel {
  /// `nil` until the feature flag is known; the list stays hidden unless it is `true`.
  public private(set) var isFeatureEnabled: Bool?
  public private(set) var artifacts: [ArtifactSummary] = []
  public private(set) var state: ListLoadState = .idle
  public private(set) var isLoadingMore = false
  /// A failed "load more" is reported apart from `state` so rows already shown stay put.
  public private(set) var loadMoreError: APIError?

  @ObservationIgnored private var pages = PageAccumulator<ArtifactSummary>()
  @ObservationIgnored private let api: any ArtifactsAPI
  @ObservationIgnored private let pageSize: Int
  @ObservationIgnored private var refreshTask: Task<Void, Never>?
  @ObservationIgnored private var loadGuard = LoadMoreGuard()

  public init(api: any ArtifactsAPI, pageSize: Int = 25) {
    self.api = api
    self.pageSize = pageSize
  }

  public var hasMore: Bool { pages.hasMore }

  public func load() async {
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
    if artifacts.isEmpty { state = .loading }
    do {
      if isFeatureEnabled != true { isFeatureEnabled = try await api.artifactsEnabled() }
      guard isFeatureEnabled == true else {
        state = .loaded
        return
      }
      let page = try await api.listArtifacts(cursor: nil, limit: pageSize)
      pages.replace(with: page)
      loadGuard.listReplaced()
      artifacts = pages.items
      loadMoreError = nil
      state = .loaded
    } catch {
      state = .failed(Self.apiError(from: error))
    }
  }

  /// Call as each row appears; fetches the next page when the row is near the end of what is loaded.
  public func loadMoreIfNeeded(currentItem: ArtifactSummary) async {
    guard let index = artifacts.firstIndex(where: { $0.id == currentItem.id }), index >= artifacts.count - 5 else {
      return
    }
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
      let page = try await api.listArtifacts(cursor: cursor, limit: pageSize)
      guard loadGuard.accept(ticket) else { return }
      pages.append(page)
      artifacts = pages.items
      loadMoreError = nil
    } catch let error where LoadMoreGuard.isCancellation(error) {
      // No error for a cancelled request, but a page a refresh replaced still arms its retry.
      _ = loadGuard.accept(ticket)
    } catch {
      guard loadGuard.accept(ticket) else { return }
      loadMoreError = Self.apiError(from: error)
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

  private static func apiError(from error: any Error) -> APIError {
    (error as? APIError) ?? .malformedResponse
  }
}

/// Loads one artifact's content for the detail screen.
@MainActor
@Observable
public final class ArtifactDetailViewModel {
  public enum Phase: Equatable, Sendable {
    case loading
    case loaded(Artifact)
    case failed(APIError)
  }

  public private(set) var phase: Phase = .loading
  public let summary: ArtifactSummary

  @ObservationIgnored private let api: any ArtifactsAPI

  public init(summary: ArtifactSummary, api: any ArtifactsAPI) {
    self.summary = summary
    self.api = api
  }

  public func load() async {
    if case .loaded = phase {} else { phase = .loading }
    do {
      phase = .loaded(try await api.artifact(id: summary.id))
    } catch is CancellationError {
      return
    } catch {
      phase = .failed((error as? APIError) ?? .malformedResponse)
    }
  }
}
