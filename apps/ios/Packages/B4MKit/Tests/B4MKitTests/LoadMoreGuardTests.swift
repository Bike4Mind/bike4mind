import XCTest

@testable import B4MKit

final class LoadMoreGuardTests: XCTestCase {
  func testATicketForTheCurrentListIsAcceptedWithoutArmingARetry() {
    var guardState = LoadMoreGuard()
    let ticket = guardState.begin()
    XCTAssertTrue(guardState.accept(ticket))
    XCTAssertFalse(guardState.takeRetry())
  }

  func testAStaleTicketIsDroppedAndArmsOneRetry() {
    var guardState = LoadMoreGuard()
    let ticket = guardState.begin()
    guardState.listReplaced()
    XCTAssertFalse(guardState.accept(ticket))
    XCTAssertTrue(guardState.takeRetry())
    XCTAssertFalse(guardState.takeRetry())
  }

  func testATicketStartedAfterTheReplaceIsAccepted() {
    var guardState = LoadMoreGuard()
    guardState.listReplaced()
    let ticket = guardState.begin()
    XCTAssertTrue(guardState.accept(ticket))
  }

  func testATicketFromBeforeACancelNeverArmsARetry() {
    var guardState = LoadMoreGuard()
    let ticket = guardState.begin()
    guardState.cancel()
    XCTAssertFalse(guardState.accept(ticket))
    XCTAssertFalse(guardState.takeRetry())
  }

  func testCancelClearsAnArmedRetry() {
    var guardState = LoadMoreGuard()
    let ticket = guardState.begin()
    guardState.listReplaced()
    XCTAssertFalse(guardState.accept(ticket))
    guardState.cancel()
    XCTAssertFalse(guardState.takeRetry())
  }

  func testTwoReplacesStillArmASingleRetry() {
    var guardState = LoadMoreGuard()
    let ticket = guardState.begin()
    guardState.listReplaced()
    guardState.listReplaced()
    XCTAssertFalse(guardState.accept(ticket))
    XCTAssertTrue(guardState.takeRetry())
    XCTAssertFalse(guardState.takeRetry())
  }
}
