import XCTest

@testable import B4MKit

final class PageAccumulatorTests: XCTestCase {
  func testAppendAccumulatesInOrderAndTracksTheCursor() {
    var pages = PageAccumulator<SessionSummary>()
    XCTAssertFalse(pages.hasLoadedFirstPage)

    pages.append(Page(items: [Samples.session("a"), Samples.session("b")], nextCursor: "c1"))
    XCTAssertTrue(pages.hasLoadedFirstPage)
    XCTAssertEqual(pages.nextCursor, "c1")

    pages.append(Page(items: [Samples.session("c")], nextCursor: nil))
    XCTAssertEqual(pages.items.map(\.id), ["a", "b", "c"])
    XCTAssertFalse(pages.hasMore)
  }

  func testRowsRepeatedAcrossPagesAppearOnce() {
    var pages = PageAccumulator<SessionSummary>()
    pages.append(Page(items: [Samples.session("a"), Samples.session("b")], nextCursor: "c1"))
    pages.append(Page(items: [Samples.session("b"), Samples.session("c")], nextCursor: nil))
    XCTAssertEqual(pages.items.map(\.id), ["a", "b", "c"])
  }

  func testReplaceStartsOver() {
    var pages = PageAccumulator<SessionSummary>()
    pages.append(Page(items: [Samples.session("a")], nextCursor: "c1"))
    pages.replace(with: Page(items: [Samples.session("z")], nextCursor: nil))
    XCTAssertEqual(pages.items.map(\.id), ["z"])
    XCTAssertNil(pages.nextCursor)
  }

  func testAnEmptyFirstPageStillCountsAsLoaded() {
    var pages = PageAccumulator<SessionSummary>()
    pages.append(Page(items: [], nextCursor: nil))
    XCTAssertTrue(pages.hasLoadedFirstPage)
    XCTAssertTrue(pages.items.isEmpty)
  }
}

@MainActor
final class SessionsViewModelTests: XCTestCase {
  func testRefreshThenLoadMoreWalksCursorsAndAccumulates() async {
    let api = FakeAPI()
    await api.setSessionPages([
      nil: Page(items: [Samples.session("a"), Samples.session("b")], nextCursor: "c2"),
      "c2": Page(items: [Samples.session("c")], nextCursor: nil),
    ])
    let model = SessionsViewModel(api: api, cache: InMemorySessionListCache(), pageSize: 2)

    await model.refresh()
    XCTAssertEqual(model.sessions.map(\.id), ["a", "b"])
    XCTAssertTrue(model.hasMore)

    await model.loadMore()
    XCTAssertEqual(model.sessions.map(\.id), ["a", "b", "c"])
    XCTAssertFalse(model.hasMore)
    let cursors = await api.sessionCursors
    XCTAssertEqual(cursors, [nil, "c2"])
  }

  func testLoadAllPagesSurfacesAnOlderMatchUnderAQuery() async {
    let api = FakeAPI()
    await api.setSessionPages([
      nil: Page(items: [Samples.session("a"), Samples.session("b")], nextCursor: "c2"),
      "c2": Page(items: [Samples.session("c"), Samples.session("d")], nextCursor: "c3"),
      "c3": Page(items: [Samples.session("e")], nextCursor: nil),
    ])
    let model = SessionsViewModel(api: api, cache: InMemorySessionListCache(), pageSize: 2)
    await model.refresh()
    XCTAssertTrue(SessionSearch.filter(model.sessions, query: Samples.session("e").title).isEmpty)

    await model.loadAllPages()

    XCTAssertFalse(model.hasMore)
    XCTAssertEqual(model.sessions.map(\.id), ["a", "b", "c", "d", "e"])
    XCTAssertEqual(SessionSearch.filter(model.sessions, query: Samples.session("e").title).map(\.id), ["e"])
    let cursors = await api.sessionCursors
    XCTAssertEqual(cursors, [nil, "c2", "c3"])
  }

  func testLoadAllPagesWaitsOutAPageAlreadyInFlight() async {
    let api = FakeAPI()
    await api.setSessionPages([
      nil: Page(items: [Samples.session("a"), Samples.session("b")], nextCursor: "c2"),
      "c2": Page(items: [Samples.session("c"), Samples.session("d")], nextCursor: "c3"),
      "c3": Page(items: [Samples.session("e")], nextCursor: nil),
    ])
    let model = SessionsViewModel(api: api, cache: InMemorySessionListCache(), pageSize: 2)
    await model.refresh()

    await api.holdSessionLists()
    let rowTriggered = Task { await model.loadMore() }
    while !model.isLoadingMore { await Task.yield() }
    let search = Task { await model.loadAllPages() }
    try? await Task.sleep(for: .milliseconds(120))
    await api.releaseSessionLists()
    await rowTriggered.value
    await search.value

    XCTAssertFalse(model.hasMore)
    XCTAssertEqual(model.sessions.map(\.id), ["a", "b", "c", "d", "e"])
    let cursors = await api.sessionCursors
    XCTAssertEqual(cursors, [nil, "c2", "c3"])
  }

  func testLoadAllPagesWithNothingMoreIsANoOp() async {
    let api = FakeAPI()
    await api.setSessionPages([nil: Page(items: [Samples.session("a")], nextCursor: nil)])
    let model = SessionsViewModel(api: api, cache: InMemorySessionListCache())
    await model.refresh()

    await model.loadAllPages()

    let cursors = await api.sessionCursors
    XCTAssertEqual(cursors, [nil])
  }

  func testALoadMoreDroppedByARefreshIsNotAppendedAndTheNextPageLoadsOnItsOwn() async {
    let api = FakeAPI()
    await api.setSessionPages([
      nil: Page(items: [Samples.session("a")], nextCursor: "c2"),
      "c2": Page(items: [Samples.session("b")], nextCursor: nil),
    ])
    let model = SessionsViewModel(api: api, cache: InMemorySessionListCache())
    await model.refresh()
    await api.holdSessionList(cursor: "c2")
    let loadMore = Task { await model.loadMore() }
    while await api.sessionCursors.count < 2 { await Task.yield() }

    await api.setSessionPages([
      nil: Page(items: [Samples.session("x")], nextCursor: "r2"),
      "c2": Page(items: [Samples.session("b")], nextCursor: nil),
      "r2": Page(items: [Samples.session("y")], nextCursor: nil),
    ])
    await model.refresh()
    XCTAssertEqual(model.sessions.map(\.id), ["x"])
    await api.releaseSessionList(cursor: "c2")
    await loadMore.value

    XCTAssertEqual(model.sessions.map(\.id), ["x", "y"])
    XCTAssertNil(model.loadMoreError)
    let cursors = await api.sessionCursors
    XCTAssertEqual(cursors, [nil, "c2", nil, "r2"])
  }

  func testACancelledLoadMoreDroppedByARefreshRetriesOutsideItsTaskWithoutAnOfflineError() async {
    let api = FakeAPI()
    await api.setSessionPages([
      nil: Page(items: [Samples.session("a")], nextCursor: "c2"),
      "c2": Page(items: [Samples.session("b")], nextCursor: nil),
    ])
    let model = SessionsViewModel(api: api, cache: InMemorySessionListCache())
    await model.refresh()
    await api.holdSessionList(cursor: "c2")
    let loadMore = Task { await model.loadMore() }
    while await api.sessionCursors.count < 2 { await Task.yield() }

    await api.setSessionPages([
      nil: Page(items: [Samples.session("x")], nextCursor: "r2"),
      "r2": Page(items: [Samples.session("y")], nextCursor: nil),
    ])
    await model.refresh()
    loadMore.cancel()
    await api.releaseSessionList(cursor: "c2")
    await loadMore.value

    await waitUntil("retried page") { await model.sessions.map(\.id) == ["x", "y"] }
    XCTAssertNil(model.loadMoreError)
    let cursors = await api.sessionCursors
    XCTAssertEqual(cursors, [nil, "c2", nil, "r2"])
  }

  func testARetryArmedBeforeAnAccountResetNeverFiresForTheNextAccount() async {
    let api = FakeAPI()
    await api.setSessionPages([
      nil: Page(items: [Samples.session("a")], nextCursor: "c2"),
      "c2": Page(items: [Samples.session("b")], nextCursor: nil),
    ])
    let model = SessionsViewModel(api: api, cache: InMemorySessionListCache())
    await model.refresh()
    await api.holdSessionList(cursor: "c2")
    let loadMore = Task { await model.loadMore() }
    while await api.sessionCursors.count < 2 { await Task.yield() }
    await model.refresh()
    await api.holdSessionList(cursor: nil)
    let staleRefresh = Task { await model.refresh() }
    while await api.sessionCursors.count < 4 { await Task.yield() }
    // The load-more lands while the second refresh is still running, so its retry stays armed.
    await api.releaseSessionList(cursor: "c2")
    await loadMore.value

    model.reset()
    await api.setSessionPages([
      nil: Page(items: [Samples.session("x")], nextCursor: "n2"),
      "n2": Page(items: [Samples.session("y")], nextCursor: nil),
    ])
    await model.refresh()
    await api.releaseSessionList(cursor: nil)
    await staleRefresh.value

    XCTAssertEqual(model.sessions.map(\.id), ["x"])
    let cursors = await api.sessionCursors
    XCTAssertEqual(cursors, [nil, "c2", nil, nil, nil])
  }

  func testPullToRefreshResetsToTheFirstPage() async {
    let api = FakeAPI()
    await api.setSessionPages([
      nil: Page(items: [Samples.session("a")], nextCursor: "c2"),
      "c2": Page(items: [Samples.session("b")], nextCursor: nil),
    ])
    let model = SessionsViewModel(api: api, cache: InMemorySessionListCache())
    await model.refresh()
    await model.loadMore()
    XCTAssertEqual(model.sessions.count, 2)

    await model.refresh()

    XCTAssertEqual(model.sessions.map(\.id), ["a"])
    XCTAssertTrue(model.hasMore)
  }

  func testSecondOpenRendersFromCacheBeforeTheNetworkAnswers() async {
    let cache = InMemorySessionListCache([Samples.session("cached")])
    let api = BlockingAPI()
    let model = SessionsViewModel(api: api, cache: cache)

    let loading = Task { await model.load() }
    await api.waitUntilRequested()

    XCTAssertEqual(model.sessions.map(\.id), ["cached"], "cached rows are on screen while the request is in flight")
    XCTAssertTrue(model.isShowingCachedRows)

    await api.release(Page(items: [Samples.session("fresh")], nextCursor: nil))
    await loading.value

    XCTAssertEqual(model.sessions.map(\.id), ["fresh"])
    XCTAssertFalse(model.isShowingCachedRows)
    let saved = await cache.load()
    XCTAssertEqual(saved?.map(\.id), ["fresh"], "the cache follows the server")
  }

  func testOfflineWithCacheKeepsRowsAndReportsTheError() async {
    let api = FakeAPI()
    await api.setFailure(.offline)
    let model = SessionsViewModel(api: api, cache: InMemorySessionListCache([Samples.session("cached")]))

    await model.load()

    XCTAssertEqual(model.sessions.map(\.id), ["cached"])
    XCTAssertEqual(model.state, .failed(.offline))
  }

  func testEmptyAccountLoadsAsEmptyNotFailed() async {
    let api = FakeAPI()
    await api.setSessionPages([nil: Page(items: [], nextCursor: nil)])
    let model = SessionsViewModel(api: api, cache: InMemorySessionListCache())
    await model.refresh()
    XCTAssertEqual(model.state, .loaded)
    XCTAssertTrue(model.sessions.isEmpty)
  }
}

/// A `B4MAPI` whose first `listSessions` call waits until the test releases it.
private actor BlockingAPI: B4MAPI {
  private var continuation: CheckedContinuation<Page<SessionSummary>, Never>?
  private var requested = false
  private var requestWaiters: [CheckedContinuation<Void, Never>] = []

  func waitUntilRequested() async {
    if requested { return }
    await withCheckedContinuation { requestWaiters.append($0) }
  }

  func release(_ page: Page<SessionSummary>) {
    continuation?.resume(returning: page)
    continuation = nil
  }

  func listSessions(cursor: String?, limit: Int) async throws -> Page<SessionSummary> {
    requested = true
    requestWaiters.forEach { $0.resume() }
    requestWaiters = []
    return await withCheckedContinuation { continuation = $0 }
  }

  func listSessionQuests(sessionID: String, cursor: String?, limit: Int) async throws -> Page<QuestTurn> {
    Page(items: [], nextCursor: nil)
  }

  func sendChatMessage(_ request: ChatSendRequest) async throws -> ChatSendReceipt { throw APIError.notFound }
  func session(id: String) async throws -> SessionSummary { throw APIError.notFound }
  func renameSession(id: String, name: String) async throws -> SessionSummary { throw APIError.notFound }
  func deleteSession(id: String) async throws {}
  func quest(id: String) async throws -> QuestTurn { throw APIError.notFound }

  func creditBalance() async throws -> CreditBalance { CreditBalance(credits: 0) }
}
