import XCTest

@testable import B4MKit

@MainActor
final class AccessibilityLabelTests: XCTestCase {
  private let now = Date(timeIntervalSince1970: 1_800_000_000)

  func testAUserBubbleReadsSpeakerTextAndTime() {
    let message = TranscriptMessage(
      id: "a", questID: "q", role: .user, text: "Plan a trip", createdAt: now.addingTimeInterval(-7_200))
    XCTAssertEqual(message.accessibilityLabel(now: now), "You: Plan a trip, 2 hours ago")
  }

  func testAnAssistantBubbleIncludesStatusAndCredits() {
    let message = TranscriptMessage(
      id: "a", questID: "q", role: .assistant, text: "Here you go", createdAt: now, status: .running, creditsUsed: 42)
    let label = message.accessibilityLabel(now: now)
    XCTAssertTrue(label.hasPrefix("Bike4Mind: Here you go, Working, "), label)
    XCTAssertTrue(label.hasSuffix("42 credits"), label)
  }

  func testAnEmptyWorkingBubbleStillSaysWhoAndWhy() {
    let message = TranscriptMessage(
      id: "a", questID: "q", role: .assistant, text: "", createdAt: now, status: .pending)
    XCTAssertEqual(message.accessibilityLabel(now: now), "Bike4Mind, Queued, Just now")
  }

  func testAPendingApprovalNamesTheTool() {
    let action = PendingAction(tool: "web_browse", parameters: [:], requestedAt: now)
    let message = TranscriptMessage(
      id: "a", questID: "q", role: .assistant, text: "", createdAt: now, status: .pending, pendingAction: action)
    XCTAssertTrue(message.accessibilityLabel(now: now).contains("Waiting for approval to run web_browse"))
  }

  func testEveryBadgeHasATitle() {
    let badges: [TranscriptMessage.Badge] = [
      .queued, .working, .stopped, .failed, .awaitingApproval, .outOfCredits(nil), .outOfCredits(.spendCapExceeded),
    ]
    for badge in badges { XCTAssertFalse(badge.title.isEmpty) }
    XCTAssertEqual(TranscriptMessage.Badge.outOfCredits(.spendCapExceeded).title, "Spend cap reached")
  }

  func testADurationSliderSpellsOutSeconds() {
    let duration = ParamControl(
      key: .duration, title: "Duration", kind: .range(min: 1, max: 20, step: 1), defaultValue: nil)
    XCTAssertEqual(duration.spokenValue(for: .number(1)), "1 second")
    XCTAssertEqual(duration.spokenValue(for: .number(12)), "12 seconds")
    XCTAssertEqual(duration.label(for: .number(12)), "12s", "the visible label stays short")
  }

  func testOtherControlsSpeakTheirVisibleLabel() {
    let count = ParamControl(key: .count, title: "Images", kind: .range(min: 1, max: 4, step: 1), defaultValue: nil)
    XCTAssertEqual(count.spokenValue(for: .number(3)), "3 images")
    let resolution = ParamControl(
      key: .resolution, title: "Resolution", kind: .choice([ParamOption(value: .text("720p"), label: "720p")]),
      defaultValue: nil)
    XCTAssertEqual(resolution.spokenValue(for: .text("720p")), "720p")
  }

  func testADiscreteDurationSpellsOutSecondsToo() throws {
    let capabilities = ModelCapabilities.video(VideoCapabilities(duration: .discrete([1, 5]), defaultDuration: 5))
    let duration = try XCTUnwrap(
      ParamControls.controls(for: capabilities, params: GenerationParams()).first { $0.key == .duration })
    XCTAssertEqual(duration.label(for: .number(5)), "5s", "the visible option label stays short")
    XCTAssertEqual(duration.spokenValue(for: .number(5)), "5 seconds")
    XCTAssertEqual(duration.spokenValue(for: .number(1)), "1 second")
  }

  func testASpokenSummarySpellsOutUnits() {
    let duration = ParamControl(
      key: .duration, title: "Duration", kind: .range(min: 1, max: 20, step: 1), defaultValue: nil)
    let params = GenerationParams([.duration: .number(8)])
    XCTAssertEqual(params.summary(controls: [duration]), "8s")
    XCTAssertEqual(params.summary(controls: [duration], spoken: true), "8 seconds")
  }

  func testAScrubberPositionReadsAsElapsedOfTotal() {
    XCTAssertEqual(MediaAccessibility.positionValue(seconds: 0, duration: 90), "0:00 of 1:30")
    XCTAssertEqual(MediaAccessibility.positionValue(seconds: 12.7, duration: 90), "0:12 of 1:30")
    XCTAssertEqual(MediaAccessibility.positionValue(seconds: 90, duration: 90), "1:30 of 1:30")
    XCTAssertEqual(MediaAccessibility.positionValue(seconds: 120, duration: 90), "1:30 of 1:30")
    XCTAssertEqual(MediaAccessibility.positionValue(seconds: -3, duration: 90), "0:00 of 1:30")
    XCTAssertEqual(MediaAccessibility.positionValue(seconds: 3_725, duration: 7_200), "1:02:05 of 2:00:00")
  }

  func testAnUnknownDurationReadsZero() {
    XCTAssertEqual(MediaAccessibility.positionValue(seconds: 5, duration: .nan), "0:00")
    XCTAssertEqual(MediaAccessibility.positionValue(seconds: 5, duration: 0), "0:00")
    XCTAssertEqual(MediaAccessibility.positionValue(seconds: .nan, duration: 60), "0:00 of 1:00")
    XCTAssertEqual(MediaAccessibility.positionValue(seconds: 0, duration: 1e300), "0:00:00 of 2562047788015215:30:07")
  }
}
