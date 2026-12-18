import XCTest

@testable import B4MKit

final class SessionSearchTests: XCTestCase {
  private func session(_ id: String, _ name: String) -> SessionSummary {
    SessionSummary(id: id, name: name, lastUsedModel: nil, firstCreated: .distantPast, lastUpdated: .distantPast)
  }

  private var sessions: [SessionSummary] {
    [
      session("1", "Quarterly Budget"), session("2", "Caf\u{00E9} menu ideas"), session("3", "Trip to Lisbon"),
      session("4", ""),
    ]
  }

  func testEmptyQueryReturnsEverythingInOrder() {
    XCTAssertEqual(SessionSearch.filter(sessions, query: "").map(\.id), ["1", "2", "3", "4"])
  }

  func testWhitespaceOnlyQueryIsNotASearch() {
    XCTAssertFalse(SessionSearch.isActive("  \n "))
    XCTAssertEqual(SessionSearch.filter(sessions, query: "   ").count, 4)
  }

  func testMatchingIgnoresCase() {
    XCTAssertEqual(SessionSearch.filter(sessions, query: "BUDGET").map(\.id), ["1"])
  }

  func testMatchingIgnoresDiacriticsBothWays() {
    XCTAssertEqual(SessionSearch.filter(sessions, query: "cafe").map(\.id), ["2"])
    XCTAssertEqual(SessionSearch.filter(sessions, query: "caf\u{00E9}").map(\.id), ["2"])
  }

  func testSurroundingWhitespaceIsTrimmed() {
    XCTAssertEqual(SessionSearch.filter(sessions, query: "  lisbon ").map(\.id), ["3"])
  }

  func testNoMatchReturnsEmpty() {
    XCTAssertTrue(SessionSearch.filter(sessions, query: "zzz").isEmpty)
  }

  func testUnnamedSessionMatchesItsDisplayedTitle() {
    XCTAssertEqual(SessionSearch.filter(sessions, query: "untitled").map(\.id), ["4"])
  }
}
