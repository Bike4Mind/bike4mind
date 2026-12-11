import XCTest

@testable import B4MKit

final class TranscriptMapperTests: XCTestCase {
  func testOldestFirstOrderIsPreservedAsPromptThenReplyPerTurn() {
    let turns = [Samples.quest("a"), Samples.quest("b"), Samples.quest("c")]

    let messages = TranscriptMapper.messages(from: turns)

    XCTAssertEqual(
      messages.map(\.id), ["a.prompt", "a.reply", "b.prompt", "b.reply", "c.prompt", "c.reply"])
    XCTAssertEqual(messages.map(\.role), [.user, .assistant, .user, .assistant, .user, .assistant])
  }

  func testPendingActionIsSurfacedOnTheAssistantBubble() throws {
    let action = PendingAction(tool: "file_delete", parameters: ["path": "/x"], requestedAt: Samples.date)
    let turn = Samples.quest("q", reply: "", status: .pending, pendingAction: action)

    let reply = try XCTUnwrap(TranscriptMapper.messages(for: turn).last)

    XCTAssertEqual(reply.role, .assistant)
    XCTAssertEqual(reply.pendingAction, action)
    XCTAssertEqual(reply.badge, .awaitingApproval)
  }

  func testRunningTurnWithoutReplyStillGetsABubbleForItsBadge() throws {
    let turn = Samples.quest("q", reply: nil, status: .running)
    let messages = TranscriptMapper.messages(for: turn)
    XCTAssertEqual(messages.count, 2)
    XCTAssertEqual(messages.last?.badge, .working)
  }

  func testFinishedTurnHasNoBadge() throws {
    let reply = try XCTUnwrap(TranscriptMapper.messages(for: Samples.quest("q")).last)
    XCTAssertNil(reply.badge)
  }

  func testLegacyTurnWithoutStatusHasNoBadge() throws {
    let reply = try XCTUnwrap(TranscriptMapper.messages(for: Samples.quest("q", status: nil)).last)
    XCTAssertNil(reply.badge)
  }

  func testStoppedAndErrorTurnsAreBadged() throws {
    let stopped = try XCTUnwrap(TranscriptMapper.messages(for: Samples.quest("s", status: .stopped)).last)
    XCTAssertEqual(stopped.badge, .stopped)

    let failed = QuestTurn(
      id: "e", prompt: "p", reply: "no credits", status: .stopped, kind: .error, errorCode: .insufficientCredits,
      createdAt: Samples.date)
    let bubble = try XCTUnwrap(TranscriptMapper.messages(for: failed).last)
    XCTAssertEqual(bubble.badge, .outOfCredits(.insufficientCredits))
  }

  func testTurnWithoutPromptOrReplyProducesNothing() {
    XCTAssertTrue(TranscriptMapper.messages(for: Samples.quest("q", prompt: nil, reply: nil)).isEmpty)
  }

  func testPendingActionLapsesAfterFifteenMinutes() {
    let action = PendingAction(tool: "t", parameters: [:], requestedAt: Samples.date)
    XCTAssertFalse(action.hasLapsed(at: Samples.date.addingTimeInterval(14 * 60)))
    XCTAssertTrue(action.hasLapsed(at: Samples.date.addingTimeInterval(16 * 60)))
  }
}

@MainActor
final class TranscriptViewModelTests: XCTestCase {
  func testPagesAccumulateOldestFirstAcrossCursors() async {
    let api = FakeAPI()
    await api.setQuestPages([
      nil: Page(items: [Samples.quest("1"), Samples.quest("2")], nextCursor: "c2"),
      "c2": Page(items: [Samples.quest("3")], nextCursor: nil),
    ])
    let model = TranscriptViewModel(sessionID: "s", api: api, pageSize: 2)

    await model.load()
    XCTAssertTrue(model.hasMore)
    XCTAssertEqual(model.messages.count, 4)

    await model.loadMore()

    XCTAssertFalse(model.hasMore)
    XCTAssertEqual(
      model.messages.map(\.questID), ["1", "1", "2", "2", "3", "3"])
    let cursors = await api.questCursors
    XCTAssertEqual(cursors, [nil, "c2"])
  }

  func testLoadMoreIsANoOpOnceExhausted() async {
    let api = FakeAPI()
    await api.setQuestPages([nil: Page(items: [Samples.quest("1")], nextCursor: nil)])
    let model = TranscriptViewModel(sessionID: "s", api: api)
    await model.load()
    await model.loadMore()
    let cursors = await api.questCursors
    XCTAssertEqual(cursors.count, 1)
  }

  func testReachingTheLastMessagesLoadsTheNextPage() async throws {
    let api = FakeAPI()
    await api.setQuestPages([
      nil: Page(items: [Samples.quest("1")], nextCursor: "c2"),
      "c2": Page(items: [Samples.quest("2")], nextCursor: nil),
    ])
    let model = TranscriptViewModel(sessionID: "s", api: api)
    await model.load()

    await model.loadMoreIfNeeded(currentMessage: try XCTUnwrap(model.messages.last))

    XCTAssertEqual(model.messages.count, 4)
  }

  func testFailureOnFirstLoadIsReportedAndRetryable() async {
    let api = FakeAPI()
    await api.setFailure(.offline)
    let model = TranscriptViewModel(sessionID: "s", api: api)

    await model.load()
    XCTAssertEqual(model.state, .failed(.offline))

    await api.setFailure(nil)
    await api.setQuestPages([nil: Page(items: [Samples.quest("1")], nextCursor: nil)])
    await model.refresh()
    XCTAssertEqual(model.state, .loaded)
    XCTAssertEqual(model.messages.count, 2)
  }

  func testFailedLoadMoreKeepsTheLoadedMessages() async {
    let api = FakeAPI()
    await api.setQuestPages([nil: Page(items: [Samples.quest("1")], nextCursor: "c2")])
    let model = TranscriptViewModel(sessionID: "s", api: api)
    await model.load()

    await api.setFailure(.rateLimited)
    await model.loadMore()

    XCTAssertEqual(model.messages.count, 2)
    XCTAssertEqual(model.loadMoreError, .rateLimited)
    XCTAssertEqual(model.state, .loaded)
  }

  func testRefreshKeepsEveryPagedInTurn() async {
    let api = FakeAPI()
    await api.setQuestPages([
      nil: Page(items: [Samples.quest("1")], nextCursor: "c2"),
      "c2": Page(items: [Samples.quest("2")], nextCursor: "c3"),
      "c3": Page(items: [Samples.quest("3")], nextCursor: nil),
    ])
    let model = TranscriptViewModel(sessionID: "s", api: api, pageSize: 1)
    await model.load()
    await model.loadMore()
    await model.loadMore()
    XCTAssertEqual(model.turns.map(\.id), ["1", "2", "3"])

    await api.setQuestPages([
      nil: Page(items: [Samples.quest("1")], nextCursor: "c2"),
      "c2": Page(items: [Samples.quest("2")], nextCursor: "c3"),
      "c3": Page(items: [Samples.quest("3")], nextCursor: "c4"),
      "c4": Page(items: [Samples.quest("4")], nextCursor: nil),
    ])
    await model.refresh()

    XCTAssertEqual(model.turns.map(\.id), ["1", "2", "3"], "a reconnect refresh must not truncate to page one")
    XCTAssertTrue(model.hasMore, "the turn added since is reachable by paging")
  }

  func testFailedRefreshKeepsTheHeldTurns() async {
    let api = FakeAPI()
    await api.setQuestPages([
      nil: Page(items: [Samples.quest("1")], nextCursor: "c2"),
      "c2": Page(items: [Samples.quest("2")], nextCursor: nil),
    ])
    let model = TranscriptViewModel(sessionID: "s", api: api, pageSize: 1)
    await model.load()
    await model.loadMore()

    await api.setFailure(.offline)
    await model.refresh()

    XCTAssertEqual(model.turns.map(\.id), ["1", "2"])
  }

  private func threePages() -> [String?: Page<QuestTurn>] {
    [
      nil: Page(items: [Samples.quest("1")], nextCursor: "c2"),
      "c2": Page(items: [Samples.quest("2")], nextCursor: "c3"),
      "c3": Page(items: [Samples.quest("3")], nextCursor: nil),
    ]
  }

  func testLoadAllFetchesEveryPageFromCold() async {
    let api = FakeAPI()
    await api.setQuestPages(threePages())
    let model = TranscriptViewModel(sessionID: "s", api: api, pageSize: 1)

    let complete = await model.loadAll()

    XCTAssertTrue(complete)
    XCTAssertEqual(model.turns.map(\.id), ["1", "2", "3"])
    let cursors = await api.questCursors
    XCTAssertEqual(cursors, [nil, "c2", "c3"])
  }

  func testLoadAllOnACompleteTranscriptMakesNoCalls() async {
    let api = FakeAPI()
    await api.setQuestPages([nil: Page(items: [Samples.quest("1")], nextCursor: nil)])
    let model = TranscriptViewModel(sessionID: "s", api: api)
    await model.load()

    let complete = await model.loadAll()

    XCTAssertTrue(complete)
    let cursors = await api.questCursors
    XCTAssertEqual(cursors, [nil])
  }

  func testLoadAllFailsOnAFailedPageAndKeepsWhatItHas() async {
    let api = FakeAPI()
    await api.setQuestPages(threePages())
    let model = TranscriptViewModel(sessionID: "s", api: api, pageSize: 1)
    await model.load()
    await api.setFailure(.offline)

    let complete = await model.loadAll()

    XCTAssertFalse(complete)
    XCTAssertEqual(model.turns.map(\.id), ["1"])
    XCTAssertEqual(model.loadMoreError, .offline)
  }

  func testLoadAllFailsWhenTheFirstPageFails() async {
    let api = FakeAPI()
    await api.setFailure(.offline)
    let model = TranscriptViewModel(sessionID: "s", api: api)

    let complete = await model.loadAll()

    XCTAssertFalse(complete)
    XCTAssertEqual(model.state, .failed(.offline))
  }

  func testLoadAllRetriesPastAStaleLoadMoreError() async {
    let api = FakeAPI()
    await api.setQuestPages(threePages())
    let model = TranscriptViewModel(sessionID: "s", api: api, pageSize: 1)
    await model.load()
    await api.setFailure(.rateLimited)
    await model.loadMore()
    XCTAssertEqual(model.loadMoreError, .rateLimited)
    await api.setFailure(nil)

    let complete = await model.loadAll()

    XCTAssertTrue(complete)
    XCTAssertNil(model.loadMoreError)
    XCTAssertEqual(model.turns.map(\.id), ["1", "2", "3"])
  }

  func testLoadAllRevalidatesACachedTailThenFetchesTheRest() async {
    let api = FakeAPI()
    let cache = SettledTranscriptCache()
    await api.setQuestPages([
      nil: Page(items: [Samples.quest("1")], nextCursor: "c2"),
      "c2": Page(items: [Samples.quest("2", status: .running)], nextCursor: "c3"),
    ])
    let first = TranscriptViewModel(sessionID: "s", api: api, pageSize: 1, cache: cache)
    await first.load()
    await first.loadMore()

    await api.setQuestPages([
      nil: Page(items: [Samples.quest("1")], nextCursor: "c2"),
      "c2": Page(items: [Samples.quest("2", reply: "finished")], nextCursor: "c3"),
      "c3": Page(items: [Samples.quest("3")], nextCursor: nil),
    ])
    let reopened = TranscriptViewModel(sessionID: "s", api: api, pageSize: 1, cache: cache)
    let complete = await reopened.loadAll()

    XCTAssertTrue(complete)
    XCTAssertEqual(reopened.turns.map(\.id), ["1", "2", "3"])
    XCTAssertEqual(reopened.turns[1].reply, "finished")
    let cursors = await api.questCursors
    XCTAssertEqual(cursors, [nil, "c2", "c2", "c3"])
  }

  func testCancelledLoadAllStopsWithoutFetching() async {
    let api = FakeAPI()
    await api.setQuestPages(threePages())
    let model = TranscriptViewModel(sessionID: "s", api: api, pageSize: 1)
    await model.load()

    let task = Task { @MainActor in
      withUnsafeCurrentTask { $0?.cancel() }
      return await model.loadAll()
    }
    let complete = await task.value

    XCTAssertFalse(complete)
    let cursors = await api.questCursors
    XCTAssertEqual(cursors, [nil])
  }
  func testCancelledColdLoadAllFetchesNothing() async {
    let api = FakeAPI()
    await api.setQuestPages(threePages())
    let model = TranscriptViewModel(sessionID: "s", api: api, pageSize: 1)

    let task = Task { @MainActor in
      withUnsafeCurrentTask { $0?.cancel() }
      return await model.loadAll()
    }
    let complete = await task.value

    XCTAssertFalse(complete)
    let cursors = await api.questCursors
    XCTAssertEqual(cursors, [])
  }

  func testLoadAllCancelledMidPageLeavesNoErrorBanner() async {
    let api = FakeAPI()
    await api.setQuestPages(threePages())
    let model = TranscriptViewModel(sessionID: "s", api: api, pageSize: 1)
    await model.load()
    await api.holdNextQuestHistory()

    let task = Task { await model.loadAll() }
    await eventually { await api.questCursors.count == 2 }
    task.cancel()
    await api.releaseQuestHistory()
    let complete = await task.value

    XCTAssertFalse(complete)
    XCTAssertNil(model.loadMoreError)
    XCTAssertEqual(model.turns.map(\.id), ["1"])
  }

  func testLoadAllWaitsOutARefreshInFlight() async throws {
    let api = FakeAPI()
    await api.setQuestPages(threePages())
    let model = TranscriptViewModel(sessionID: "s", api: api, pageSize: 1)
    await api.holdNextQuestHistory()
    let refresh = Task { await model.refresh() }
    await eventually { await api.questCursors.count == 1 }

    let task = Task { await model.loadAll() }
    try await Task.sleep(for: .milliseconds(200))
    await api.releaseQuestHistory()
    await refresh.value
    let complete = await task.value

    XCTAssertTrue(complete)
    XCTAssertEqual(model.turns.map(\.id), ["1", "2", "3"])
    let cursors = await api.questCursors
    XCTAssertEqual(cursors, [nil, "c2", "c3"])
  }

  func testLoadAllWaitsOutAPageAlreadyInFlight() async throws {
    let api = FakeAPI()
    await api.setQuestPages(threePages())
    let model = TranscriptViewModel(sessionID: "s", api: api, pageSize: 1)
    await model.load()
    await api.holdNextQuestHistory()
    let page = Task { await model.loadMore() }
    await eventually { await api.questCursors.count == 2 }

    let task = Task { await model.loadAll() }
    try await Task.sleep(for: .milliseconds(200))
    await api.releaseQuestHistory()
    await page.value
    let complete = await task.value

    XCTAssertTrue(complete)
    let cursors = await api.questCursors
    XCTAssertEqual(cursors, [nil, "c2", "c3"])
  }

  func testLoadAllSurvivesARefreshThatRunsWhileItsPageIsInFlight() async throws {
    let api = FakeAPI()
    await api.setQuestPages(threePages())
    let model = TranscriptViewModel(sessionID: "s", api: api, pageSize: 1)
    await model.load()
    await api.holdNextQuestHistory()
    let task = Task { await model.loadAll() }
    await eventually { await api.questCursors.count == 2 }

    await model.refresh()
    await api.releaseQuestHistory()
    let complete = await task.value

    XCTAssertTrue(complete)
    XCTAssertEqual(model.turns.map(\.id), ["1", "2", "3"])
    // The refresh replaced the list, so the in-flight c2 page is dropped and fetched again.
    let cursors = await api.questCursors
    XCTAssertEqual(cursors, [nil, "c2", nil, "c2", "c3"])
  }

  func testLoadAllStopsOnAPageThatRepeatsItsCursor() async throws {
    let api = FakeAPI()
    await api.setQuestPages([
      nil: Page(items: [Samples.quest("1")], nextCursor: "c2"),
      "c2": Page(items: [Samples.quest("2")], nextCursor: "c2"),
    ])
    let model = TranscriptViewModel(sessionID: "s", api: api, pageSize: 1)
    await model.load()

    let task = Task { await model.loadAll() }
    try await Task.sleep(for: .milliseconds(300))
    task.cancel()
    let complete = await task.value

    XCTAssertFalse(complete)
    let cursors = await api.questCursors
    XCTAssertEqual(cursors, [nil, "c2"])
  }

  func testALoadMoreDroppedByARefreshIsNotAppendedAndTheNextPageLoadsOnItsOwn() async {
    let api = FakeAPI()
    let cache = SettledTranscriptCache()
    await api.setQuestPages([
      nil: Page(items: [Samples.quest("1")], nextCursor: "c2"),
      "c2": Page(items: [Samples.quest("2")], nextCursor: nil),
    ])
    let model = TranscriptViewModel(sessionID: "s", api: api, pageSize: 1, cache: cache)
    await model.load()
    await api.holdQuestHistory(cursor: "c2")
    let loadMore = Task { await model.loadMore() }
    while await api.questCursors.count < 2 { await Task.yield() }

    await api.setQuestPages([
      nil: Page(items: [Samples.quest("9")], nextCursor: "r2"),
      "r2": Page(items: [Samples.quest("10")], nextCursor: nil),
    ])
    await model.refresh()
    XCTAssertEqual(model.turns.map(\.id), ["9"])
    await api.releaseHeldQuestCursor()
    await loadMore.value

    XCTAssertEqual(model.turns.map(\.id), ["9", "10"])
    XCTAssertNil(model.loadMoreError)
    let cursors = await api.questCursors
    XCTAssertEqual(cursors, [nil, "c2", nil, "r2"])
    let cached = cache.load(sessionID: "s", pageSize: 1)?.pages.flatMap { $0.items.map(\.id) } ?? []
    XCTAssertEqual(cached, ["9", "10"])
  }

  func testACancelledLoadMoreDroppedByARefreshRetriesOutsideItsTaskWithoutAnOfflineError() async {
    let api = FakeAPI()
    await api.setQuestPages([
      nil: Page(items: [Samples.quest("1")], nextCursor: "c2"),
      "c2": Page(items: [Samples.quest("2")], nextCursor: nil),
    ])
    let model = TranscriptViewModel(sessionID: "s", api: api, pageSize: 1)
    await model.load()
    await api.holdQuestHistory(cursor: "c2")
    let loadMore = Task { await model.loadMore() }
    while await api.questCursors.count < 2 { await Task.yield() }

    await api.setQuestPages([
      nil: Page(items: [Samples.quest("9")], nextCursor: "r2"),
      "r2": Page(items: [Samples.quest("10")], nextCursor: nil),
    ])
    await model.refresh()
    loadMore.cancel()
    await api.releaseHeldQuestCursor()
    await loadMore.value

    await waitUntil("retried page") { await model.turns.map(\.id) == ["9", "10"] }
    XCTAssertNil(model.loadMoreError)
    let cursors = await api.questCursors
    XCTAssertEqual(cursors, [nil, "c2", nil, "r2"])
  }

  func testACancelledLoadMoreReportsNoOfflineError() async {
    let api = FakeAPI()
    await api.setQuestPages([
      nil: Page(items: [Samples.quest("1")], nextCursor: "c2"),
      "c2": Page(items: [Samples.quest("2")], nextCursor: nil),
    ])
    let model = TranscriptViewModel(sessionID: "s", api: api, pageSize: 1)
    await model.load()
    await api.holdQuestHistory(cursor: "c2")
    let loadMore = Task { await model.loadMore() }
    while await api.questCursors.count < 2 { await Task.yield() }
    loadMore.cancel()
    await api.releaseHeldQuestCursor()
    await loadMore.value

    XCTAssertNil(model.loadMoreError)
    XCTAssertEqual(model.turns.map(\.id), ["1"])
  }

  func testARetryDroppedByASecondRefreshRetriesOncePerRefresh() async {
    let api = FakeAPI()
    await api.setQuestPages([
      nil: Page(items: [Samples.quest("1")], nextCursor: "c2"),
      "c2": Page(items: [Samples.quest("2")], nextCursor: nil),
    ])
    let model = TranscriptViewModel(sessionID: "s", api: api, pageSize: 1)
    await model.load()
    await api.holdQuestHistory(cursor: "c2")
    let loadMore = Task { await model.loadMore() }
    while await api.questCursors.count < 2 { await Task.yield() }

    await api.setQuestPages([
      nil: Page(items: [Samples.quest("9")], nextCursor: "r2"),
      "r2": Page(items: [Samples.quest("10")], nextCursor: nil),
    ])
    await model.refresh()
    await api.holdQuestHistory(cursor: "r2")
    await api.releaseHeldQuestCursor()
    while await api.questCursors.count < 4 { await Task.yield() }

    await api.setQuestPages([
      nil: Page(items: [Samples.quest("20")], nextCursor: "s2"),
      "s2": Page(items: [Samples.quest("21")], nextCursor: nil),
    ])
    await model.refresh()
    await api.releaseHeldQuestCursor()
    await loadMore.value

    XCTAssertEqual(model.turns.map(\.id), ["20", "21"])
    let cursors = await api.questCursors
    XCTAssertEqual(cursors, [nil, "c2", nil, "r2", nil, "s2"])
  }

  func testALoadMoreAcceptedBeforeTheRefreshReplacesIsReFetchedNotLost() async {
    let api = FakeAPI()
    await api.setQuestPages([
      nil: Page(items: [Samples.quest("1")], nextCursor: "c2"),
      "c2": Page(items: [Samples.quest("2")], nextCursor: nil),
    ])
    let model = TranscriptViewModel(sessionID: "s", api: api, pageSize: 1)
    await model.load()
    await api.holdQuestHistory(cursor: "c2")
    let loadMore = Task { await model.loadMore() }
    while await api.questCursors.count < 2 { await Task.yield() }
    await api.holdNextQuestHistory()
    let refresh = Task { await model.refresh() }
    while await api.questCursors.count < 3 { await Task.yield() }

    await api.releaseHeldQuestCursor()
    await loadMore.value
    await api.releaseQuestHistory()
    await refresh.value

    XCTAssertEqual(model.turns.map(\.id), ["1", "2"])
    let cursors = await api.questCursors
    XCTAssertEqual(cursors, [nil, "c2", nil, "c2"])
  }
}
