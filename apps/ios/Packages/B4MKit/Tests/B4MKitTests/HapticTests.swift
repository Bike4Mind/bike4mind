import SwiftUI
import XCTest

@testable import B4MKit

final class HapticTests: XCTestCase {
  func testFeedbackPerCase() {
    XCTAssertEqual(Haptic.tap.feedback, .impact(weight: .light))
    XCTAssertEqual(Haptic.started.feedback, .impact(weight: .light))
    XCTAssertEqual(Haptic.needsAttention.feedback, .warning)
    XCTAssertEqual(Haptic.finished.feedback, .success)
    XCTAssertEqual(Haptic.failed.feedback, .error)
  }

  func testGenerationTicksOnlyOnReachingSuccessOrFailure() {
    let failed = GenerationPhase.failed(.insufficientCredits)
    XCTAssertEqual(Haptic.generation(from: .running(progress: 0.6), to: .succeeded), .finished)
    XCTAssertEqual(Haptic.generation(from: .queued, to: .succeeded), .finished)
    XCTAssertEqual(Haptic.generation(from: .running(progress: nil), to: failed), .failed)
    XCTAssertEqual(Haptic.generation(from: .queued, to: failed), .failed)
  }

  func testGenerationStaysSilentOtherwise() {
    let failed = GenerationPhase.failed(.insufficientCredits)
    XCTAssertNil(
      Haptic.generation(from: .running(progress: 0.2), to: .running(progress: 0.6)), "progress is not a tick")
    XCTAssertNil(Haptic.generation(from: .queued, to: .running(progress: nil)))
    XCTAssertNil(Haptic.generation(from: .queued, to: .queued))
    XCTAssertNil(Haptic.generation(from: .queued, to: .cancelled), "a cancel is the user's own action")
    XCTAssertNil(Haptic.generation(from: .running(progress: 0.5), to: .cancelled))
    XCTAssertNil(Haptic.generation(from: .succeeded, to: .succeeded))
    XCTAssertNil(Haptic.generation(from: failed, to: failed))
    XCTAssertNil(Haptic.generation(from: .succeeded, to: failed), "a terminal row already ticked")
    XCTAssertNil(Haptic.generation(from: nil, to: .succeeded), "a restored row is not news")
    XCTAssertNil(Haptic.generation(from: nil, to: failed))
  }

  func testApprovalTicksWhenTheAnswerLandsOrIsRefused() {
    let answered = ApprovalCardState.answered(PendingActionResult(decision: .approve))
    let refused = ApprovalCardState.failed(.refused("This action cannot be confirmed."))
    XCTAssertEqual(Haptic.approval(from: .submitting(.approve), to: answered), .finished)
    XCTAssertEqual(Haptic.approval(from: nil, to: answered), .finished)
    XCTAssertEqual(Haptic.approval(from: .open, to: answered), .finished)
    XCTAssertEqual(Haptic.approval(from: .submitting(.deny), to: refused), .failed)
    XCTAssertEqual(Haptic.approval(from: answered, to: refused), .failed)
    XCTAssertEqual(Haptic.approval(from: .submitting(.approve), to: .failed(.api(.offline))), .failed)
  }

  func testApprovalStaysSilentOtherwise() {
    let answered = ApprovalCardState.answered(PendingActionResult(decision: .approve))
    let refused = ApprovalCardState.failed(.notFound)
    XCTAssertNil(Haptic.approval(from: answered, to: answered))
    XCTAssertNil(Haptic.approval(from: refused, to: refused))
    XCTAssertNil(Haptic.approval(from: .submitting(.approve), to: nil))
    XCTAssertNil(Haptic.approval(from: nil, to: .submitting(.approve)))
    XCTAssertNil(Haptic.approval(from: .open, to: .submitting(.deny)))
    XCTAssertNil(Haptic.approval(from: refused, to: .open))
    XCTAssertNil(Haptic.approval(from: nil, to: nil))
    for settled in [PendingActionFailure.replaced, .expired, .alreadyResolved] {
      XCTAssertNil(Haptic.approval(from: .submitting(.approve), to: .failed(settled)), "\(settled) is not an error")
    }
  }
}
