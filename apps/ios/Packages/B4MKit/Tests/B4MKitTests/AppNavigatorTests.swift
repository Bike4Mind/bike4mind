import XCTest

@testable import B4MKit

@MainActor
final class AppNavigatorTests: XCTestCase {
  func testSessionRoutePushesDetailOverWhateverWasOpen() {
    let navigator = AppNavigator()
    navigator.apply(.media)
    navigator.apply(.session(id: "s1"))
    XCTAssertEqual(navigator.sessionPath.map(\.sessionID), ["s1"])
  }

  func testANewConversationHandsItsFirstTurnToItsScreenOnce() {
    let navigator = AppNavigator()
    let turn = QuestTurn(id: "q1", prompt: "Hi", reply: nil, status: .pending, createdAt: Date())
    navigator.openNewConversation(sessionID: "s1", firstTurn: turn)
    XCTAssertEqual(navigator.sessionPath.map(\.sessionID), ["s1"])
    XCTAssertNil(navigator.takeOpeningTurn(forSession: "s2"))
    XCTAssertEqual(navigator.takeOpeningTurn(forSession: "s1")?.id, "q1")
    XCTAssertNil(navigator.takeOpeningTurn(forSession: "s1"))
  }

  func testBriefRoutePushesTheBriefAndReportsItShowing() {
    let navigator = AppNavigator()
    navigator.isDrawerOpen = true
    navigator.apply(.brief(id: "b1"))
    XCTAssertEqual(navigator.sessionPath, [.brief(id: "b1")])
    XCTAssertFalse(navigator.isDrawerOpen)
    XCTAssertTrue(navigator.isShowing(.brief(id: "b1")))
    XCTAssertFalse(navigator.isShowing(.brief(id: "b2")))
  }

  func testOpenLatestBriefPushesAnIdlessBrief() {
    let navigator = AppNavigator()
    navigator.openLatestBrief()
    XCTAssertEqual(navigator.sessionPath, [.brief(id: nil)])
  }

  func testTheLatestBriefRouteFromTheWidgetPushesAnIdlessBrief() {
    let navigator = AppNavigator()
    navigator.apply(.brief(id: nil))
    XCTAssertEqual(navigator.sessionPath, [.brief(id: nil)])
    XCTAssertTrue(navigator.isShowing(.brief(id: nil)))
  }

  func testTheLatestBriefIsNotAssumedToBeThePushedBrief() {
    let navigator = AppNavigator()
    navigator.openLatestBrief()
    XCTAssertFalse(navigator.isShowing(.brief(id: "b2")))
  }

  func testPushSessionKeepsTheBriefBelowIt() {
    let navigator = AppNavigator()
    navigator.apply(.brief(id: "b1"))
    navigator.pushSession(id: "s1")
    XCTAssertEqual(navigator.sessionPath.count, 2)
    XCTAssertEqual(navigator.sessionPath.last?.sessionID, "s1")
    navigator.pushSession(id: "s1")
    XCTAssertEqual(navigator.sessionPath.count, 2)
  }

  func testSameSessionDoesNotStackTwice() {
    let navigator = AppNavigator()
    navigator.apply(.session(id: "s1"))
    navigator.apply(.session(id: "s1"))
    XCTAssertEqual(navigator.sessionPath.count, 1)
  }

  func testDifferentSessionReplacesTheStack() {
    let navigator = AppNavigator()
    navigator.apply(.session(id: "s1"))
    navigator.apply(.session(id: "s2"))
    XCTAssertEqual(navigator.sessionPath.map(\.sessionID), ["s2"])
  }

  func testMediaRoutePushesStudio() {
    let navigator = AppNavigator()
    navigator.apply(.media)
    XCTAssertEqual(navigator.sessionPath, [.studio])
    XCTAssertTrue(navigator.isShowing(.media))
    XCTAssertFalse(navigator.isShowing(.home))
  }

  func testSettingsRoutePushesSettingsOnHome() {
    let navigator = AppNavigator()
    navigator.sessionPath = [.sessionList, .session(.placeholder(id: "s1"))]
    navigator.apply(.settings)
    XCTAssertEqual(navigator.sessionPath, [.settings])
    XCTAssertTrue(navigator.isShowing(.settings))
    // Home's composer drops focus whenever home is covered, Settings included.
    XCTAssertFalse(navigator.isShowing(.home))
    navigator.apply(.media)
    XCTAssertFalse(navigator.isShowing(.settings))
  }

  func testLakesRouteOpensTheNativeList() {
    let navigator = AppNavigator()
    navigator.apply(.media)
    navigator.apply(.lakes)
    XCTAssertEqual(navigator.sessionPath, [.lakes])
    XCTAssertNil(navigator.externalURL)
    XCTAssertTrue(navigator.isShowing(.lakes))
    XCTAssertFalse(navigator.isShowing(.home))
  }

  func testLakeRoutePushesTheLakeAboveTheList() {
    let navigator = AppNavigator()
    navigator.apply(.lake(id: "l1"))
    XCTAssertEqual(navigator.sessionPath, [.lakes, .lake(id: "l1")])
    XCTAssertNil(navigator.externalURL)
    XCTAssertTrue(navigator.isShowing(.lake(id: "l1")))
    XCTAssertFalse(navigator.isShowing(.lake(id: "l2")))
    XCTAssertFalse(navigator.isShowing(.lakes))
  }

  func testLakeRouteWithAnInvalidIDIsIgnored() {
    let navigator = AppNavigator()
    navigator.apply(.media)
    navigator.apply(.lake(id: "../l1"))
    XCTAssertEqual(navigator.sessionPath, [.studio])
    XCTAssertNil(navigator.externalURL)
  }

  func testComposeRequestCarriesAKnownSessionName() {
    let navigator = AppNavigator()
    navigator.apply(.compose(ComposeRequest(target: .session(id: "s1"), sessionName: "Trip plan")))
    XCTAssertEqual(navigator.sessionPath, [.session(.placeholder(id: "s1", name: "Trip plan"))])
  }

  func testHomeRoutePopsToTheStartOfChat() {
    let navigator = AppNavigator()
    navigator.sessionPath = [.sessionList, .session(.placeholder(id: "s1"))]
    navigator.apply(.home)
    XCTAssertTrue(navigator.sessionPath.isEmpty)
    XCTAssertTrue(navigator.isShowing(.home))
  }

  func testHomeIsNotShowingUnderAPush() {
    let navigator = AppNavigator()
    XCTAssertTrue(navigator.isShowing(.home))
    navigator.apply(.session(id: "s1"))
    XCTAssertFalse(navigator.isShowing(.home))
    navigator.apply(.home)
    XCTAssertTrue(navigator.isShowing(.home))
    navigator.apply(.media)
    XCTAssertFalse(navigator.isShowing(.home))
  }

  func testDrawerStateNeverChangesWhetherHomeIsShowing() {
    let navigator = AppNavigator()
    navigator.isDrawerOpen = true
    XCTAssertTrue(navigator.isShowing(.home))
  }

  func testEveryRouteClosesTheDrawer() {
    let routes: [Route] = [
      .home, .sessions, .settings, .media, .session(id: "s1"), .lakes, .lake(id: "l1"),
      .compose(ComposeRequest(target: .newConversation)),
    ]
    for route in routes {
      let navigator = AppNavigator()
      navigator.isDrawerOpen = true
      navigator.apply(route)
      XCTAssertFalse(navigator.isDrawerOpen, "\(route)")
    }
  }

  func testOpeningARecentNotebookKeepsItsNameAndClosesTheDrawer() {
    let navigator = AppNavigator()
    navigator.isDrawerOpen = true
    let summary = SessionSummary.placeholder(id: "s1", name: "Trip plan")
    navigator.openSession(summary)
    XCTAssertEqual(navigator.sessionPath, [.session(summary)])
    XCTAssertFalse(navigator.isDrawerOpen)
  }

  func testSessionsRouteShowsTheHistoryOnTopOfHome() {
    let navigator = AppNavigator()
    navigator.sessionPath = [.session(.placeholder(id: "s1"))]
    navigator.apply(.sessions)
    XCTAssertEqual(navigator.sessionPath, [.sessionList])
    XCTAssertTrue(navigator.isShowing(.sessions))
    XCTAssertFalse(navigator.isShowing(.home))
  }

  func testSessionOpenedFromTheHistoryKeepsTheHistoryUnderIt() {
    let navigator = AppNavigator()
    navigator.sessionPath = [.sessionList, .session(.placeholder(id: "s1"))]
    navigator.apply(.session(id: "s1"))
    XCTAssertEqual(navigator.sessionPath.map(\.sessionID), [nil, "s1"])
    XCTAssertTrue(navigator.isShowing(.session(id: "s1")))
  }

  func testLinkedSessionIsPushedStraightOnHomeSoBackLandsThere() {
    let navigator = AppNavigator()
    navigator.sessionPath = [.sessionList, .session(.placeholder(id: "s1"))]
    navigator.apply(.session(id: "s2"))
    XCTAssertEqual(navigator.sessionPath.map(\.sessionID), ["s2"])
  }

  func testNewConversationComposePopsToHomeAndIsTakenExactlyOnce() {
    let navigator = AppNavigator()
    navigator.sessionPath = [.sessionList, .session(.placeholder(id: "s1"))]
    navigator.apply(.compose(ComposeRequest(target: .newConversation, draft: "hi")))
    XCTAssertTrue(navigator.sessionPath.isEmpty)
    XCTAssertNil(navigator.takeComposeRequest(forSession: "s1"))
    XCTAssertEqual(navigator.takeNewConversationRequest()?.draft, "hi")
    XCTAssertNil(navigator.takeNewConversationRequest())
  }

  func testSessionComposeIsNotTakenByTheStartOfChat() {
    let navigator = AppNavigator()
    navigator.apply(.compose(ComposeRequest(target: .session(id: "s1"))))
    XCTAssertNil(navigator.takeNewConversationRequest())
    XCTAssertNotNil(navigator.takeComposeRequest(forSession: "s1"))
  }

  func testWebRouteSurfacesExternalURLOnce() {
    let navigator = AppNavigator()
    let url = URL(string: "https://app.bike4mind.com/pricing")!
    navigator.apply(.web(url))
    XCTAssertEqual(navigator.externalURL, url)
    navigator.consumeExternalURL()
    XCTAssertNil(navigator.externalURL)
  }

  func testRouteBeforeShellIsReadyWaitsThenApplies() {
    let navigator = AppNavigator()
    navigator.open(.session(id: "s1"), isShellReady: false)
    XCTAssertTrue(navigator.sessionPath.isEmpty)
    navigator.releasePendingRoute()
    XCTAssertEqual(navigator.sessionPath.map(\.sessionID), ["s1"])
    navigator.releasePendingRoute()
    XCTAssertEqual(navigator.sessionPath.count, 1)
  }

  func testResetDiscardsPendingRoute() {
    let navigator = AppNavigator()
    navigator.open(.session(id: "s1"), isShellReady: false)
    navigator.reset()
    navigator.releasePendingRoute()
    XCTAssertTrue(navigator.sessionPath.isEmpty)
  }

  func testResetReturnsToHomeWithNothingPending() {
    let navigator = AppNavigator()
    navigator.apply(.compose(ComposeRequest(target: .session(id: "s1"), sessionName: "Old notebook")))
    navigator.apply(.lakes)
    XCTAssertEqual(navigator.sessionPath, [.lakes])
    navigator.isDrawerOpen = true
    navigator.reset()
    XCTAssertTrue(navigator.isShowing(.home))
    XCTAssertTrue(navigator.sessionPath.isEmpty)
    XCTAssertFalse(navigator.isDrawerOpen)
    XCTAssertNil(navigator.takeComposeRequest(forSession: "s1"))
    XCTAssertNil(navigator.externalURL)
  }

  func testUniversalLinkAndTapShareTheSamePath() {
    let navigator = AppNavigator()
    let handler = IncomingEventHandler(navigator: navigator, isShellReady: { true })
    XCTAssertTrue(handler.handle(url: URL(string: "https://app.bike4mind.com/sessions/u1")!))
    XCTAssertEqual(navigator.sessionPath.map(\.sessionID), ["u1"])
    handler.didTapNotification(NotificationPayload(sessionID: "t1"))
    XCTAssertEqual(navigator.sessionPath.map(\.sessionID), ["t1"])
    XCTAssertFalse(handler.handle(url: URL(string: "https://evil.example/sessions/x")!))
  }

  func testSidebarSelectionFollowsEveryRoute() {
    let cases: [(Route, SidebarItem)] = [
      (.home, .newChat),
      (.sessions, .allNotebooks),
      (.settings, .account),
      (.session(id: "s1"), .notebook(id: "s1")),
      (.compose(ComposeRequest(target: .newConversation)), .newChat),
      (.compose(ComposeRequest(target: .session(id: "s2"))), .notebook(id: "s2")),
      (.media, .studio),
      (.brief(id: "b1"), .brief),
    ]
    for (route, expected) in cases {
      let navigator = AppNavigator()
      navigator.apply(.settings)
      navigator.apply(route)
      XCTAssertEqual(navigator.sidebarSelection, expected, "\(route)")
    }
  }

  func testExternalRoutesKeepTheSelection() {
    let navigator = AppNavigator()
    navigator.apply(.media)
    navigator.apply(.web(URL(string: "https://app.bike4mind.com/other")!))
    XCTAssertEqual(navigator.sidebarSelection, .studio)
  }

  func testLakeRoutesSelectTheLakesRow() {
    let navigator = AppNavigator()
    navigator.apply(.lake(id: "l1"))
    XCTAssertEqual(navigator.sidebarSelection, .lakes)
    navigator.apply(.home)
    navigator.openLakes()
    XCTAssertEqual(navigator.sidebarSelection, .lakes)
    XCTAssertEqual(navigator.sessionPath, [.lakes])
  }

  func testSidebarSelectionFollowsTheDrawerRows() {
    let navigator = AppNavigator()
    XCTAssertEqual(navigator.sidebarSelection, .newChat)
    navigator.openLatestBrief()
    XCTAssertEqual(navigator.sidebarSelection, .brief)
    navigator.openArtifacts()
    XCTAssertEqual(navigator.sidebarSelection, .artifacts)
    navigator.openSession(.placeholder(id: "s1", name: "Trip"))
    XCTAssertEqual(navigator.sidebarSelection, .notebook(id: "s1"))
    navigator.startVoiceConversation(.newConversation)
    XCTAssertEqual(navigator.sidebarSelection, .newChat)
  }

  func testAConversationPushedOverAnotherScreenSelectsTheNotebook() {
    let navigator = AppNavigator()
    navigator.apply(.brief(id: "b1"))
    navigator.pushSession(id: "s1")
    XCTAssertEqual(navigator.sidebarSelection, .notebook(id: "s1"))
    navigator.sessionPath.removeLast()
    XCTAssertEqual(navigator.sidebarSelection, .brief)

    navigator.apply(.sessions)
    navigator.pushSession(id: "s2")
    XCTAssertEqual(navigator.sidebarSelection, .notebook(id: "s2"))
  }

  func testWideningClosesTheDrawerAndKeepsTheScreen() {
    let navigator = AppNavigator()
    navigator.apply(.brief(id: "b1"))
    navigator.isDrawerOpen = true
    navigator.setSidebarLayout(true)
    XCTAssertTrue(navigator.usesSidebarLayout)
    XCTAssertFalse(navigator.isDrawerOpen)
    XCTAssertEqual(navigator.sessionPath, [.brief(id: "b1")])
  }

  func testNarrowingLeavesTheDrawerAlone() {
    let navigator = AppNavigator()
    navigator.setSidebarLayout(true)
    navigator.isDrawerOpen = true
    navigator.setSidebarLayout(false)
    XCTAssertFalse(navigator.usesSidebarLayout)
    XCTAssertTrue(navigator.isDrawerOpen)
  }

  func testFlippingTheLayoutKeepsThePathAndTheDraft() {
    let navigator = AppNavigator()
    navigator.apply(.compose(ComposeRequest(target: .session(id: "s1"), draft: "hi")))
    navigator.pushSession(id: "s2")
    let path = navigator.sessionPath
    navigator.setSidebarLayout(true)
    navigator.setSidebarLayout(false)
    navigator.setSidebarLayout(true)
    XCTAssertEqual(navigator.sessionPath, path)
    XCTAssertEqual(navigator.takeComposeRequest(forSession: "s1")?.draft, "hi")
  }

  func testAColdStartRouteLandsTheSameInTheSidebarLayout() {
    let navigator = AppNavigator()
    navigator.open(.session(id: "s1"), isShellReady: false)
    navigator.setSidebarLayout(true)
    XCTAssertTrue(navigator.sessionPath.isEmpty)
    navigator.releasePendingRoute()
    XCTAssertEqual(navigator.sessionPath.map(\.sessionID), ["s1"])
    XCTAssertEqual(navigator.sidebarSelection, .notebook(id: "s1"))
  }

  func testResetKeepsTheLayout() {
    let navigator = AppNavigator()
    navigator.setSidebarLayout(true)
    navigator.apply(.settings)
    navigator.reset()
    XCTAssertTrue(navigator.usesSidebarLayout)
    XCTAssertEqual(navigator.sidebarSelection, .newChat)
  }

}

@MainActor
final class VoiceNavigationTests: XCTestCase {
  func testABriefStartedConversationCarriesTheBriefID() {
    let navigator = AppNavigator()

    navigator.startVoiceConversation(.newConversation, briefID: "b1")
    XCTAssertEqual(navigator.voiceRequest?.briefID, "b1")
    XCTAssertEqual(navigator.voiceRequest?.target, .newConversation)

    navigator.startVoiceConversation(.session("s1"))
    XCTAssertNil(navigator.voiceRequest?.briefID)
  }

  func testListeningFromABriefKeepsTheBriefOnScreen() {
    let navigator = AppNavigator()
    navigator.apply(.brief(id: "b1"))

    navigator.startVoiceConversation(.newConversation, briefID: "b1")

    XCTAssertTrue(navigator.isShowing(.brief(id: "b1")))
    XCTAssertFalse(navigator.isShowing(.home))
  }

  func testListeningFromANotificationLandsOnThatBrief() {
    let navigator = AppNavigator()
    navigator.apply(.settings)

    navigator.startVoiceConversation(.newConversation, briefID: "b2")

    XCTAssertTrue(navigator.isShowing(.brief(id: "b2")))
  }

  func testStartingFromTheDrawerLandsOnHomeAndPresentsTheConversation() {
    let navigator = AppNavigator()
    navigator.apply(.settings)
    navigator.isDrawerOpen = true

    navigator.startVoiceConversation(.newConversation)

    XCTAssertEqual(navigator.voiceRequest?.target, .newConversation)
    XCTAssertTrue(navigator.isShowing(.home))
    XCTAssertFalse(navigator.isDrawerOpen)
  }

  func testAConversationInASessionLeavesTheStackAlone() {
    let navigator = AppNavigator()
    navigator.apply(.session(id: "s1"))

    navigator.startVoiceConversation(.session("s1"))

    XCTAssertTrue(navigator.isShowing(.session(id: "s1")))
  }

  func testEndingANewConversationOpensTheSessionItStarted() {
    let navigator = AppNavigator()
    navigator.startVoiceConversation(.newConversation)

    navigator.endVoiceConversation(startedSessionID: "fresh")

    XCTAssertNil(navigator.voiceRequest)
    XCTAssertTrue(navigator.isShowing(.session(id: "fresh")))
  }

  func testEndingWithoutAReplyStaysOnHome() {
    let navigator = AppNavigator()
    navigator.startVoiceConversation(.newConversation)

    navigator.endVoiceConversation(startedSessionID: nil)

    XCTAssertNil(navigator.voiceRequest)
    XCTAssertTrue(navigator.isShowing(.home))
  }

  func testResetDropsTheConversation() {
    let navigator = AppNavigator()
    navigator.startVoiceConversation(.newConversation)
    navigator.reset()
    XCTAssertNil(navigator.voiceRequest)
  }
}
