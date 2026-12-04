import SwiftUI
import XCTest

@testable import B4MKit

final class ReduceMotionTests: XCTestCase {
  func testReduceMotionDropsTheAnimation() {
    XCTAssertNil(ReduceMotion.animation(.snappy(duration: 0.28), reduceMotion: true))
  }

  func testWithoutReduceMotionTheBaseAnimationIsKept() {
    let base = Animation.easeInOut(duration: 0.2)
    XCTAssertEqual(ReduceMotion.animation(base, reduceMotion: false), base)
  }

  func testANilBaseStaysNil() {
    XCTAssertNil(ReduceMotion.animation(nil, reduceMotion: false))
    XCTAssertNil(ReduceMotion.animation(nil, reduceMotion: true))
  }
}
