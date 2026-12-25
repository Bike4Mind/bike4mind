import AVFAudio
import XCTest

@testable import B4MKit

final class TurnDelayMeterTests: XCTestCase {
  /// 10 ms buffers, as the SDK delivers them. Levels outside the given ranges are room noise and digital silence.
  private func onsets(
    caller: [ClosedRange<Double>], agent: [ClosedRange<Double>], interruptedAt: Double? = nil, until end: Double = 12,
    noise: Double = -70
  ) -> [TurnDelayMeter.Onset] {
    var meter = TurnDelayMeter()
    var found: [TurnDelayMeter.Onset] = []
    for step in 0...Int(end * 100) {
      let time = Double(step) / 100
      if let interruptedAt, step == Int(interruptedAt * 100) { meter.interrupted() }
      let callerLevel = caller.contains { $0.contains(time) } ? -25 : noise
      meter.microphone(level: callerLevel, duration: 0.01, at: time)
      let agentLevel = agent.contains { $0.contains(time) } ? -20 : AudioLevel.silence
      if let onset = meter.agent(level: agentLevel, at: time) { found.append(onset) }
    }
    return found
  }

  private func assertDelays(
    _ found: [TurnDelayMeter.Onset], _ expected: [Double?], file: StaticString = #filePath, line: UInt = #line
  ) {
    XCTAssertEqual(found.count, expected.count, file: file, line: line)
    for (onset, delay) in zip(found, expected) {
      guard let delay else {
        XCTAssertNil(onset.delay, file: file, line: line)
        continue
      }
      XCTAssertEqual(onset.delay ?? -1, delay, accuracy: 0.03, file: file, line: line)
    }
  }

  func testDelayRunsFromTheEndOfSpeechToTheFirstAgentAudio() {
    assertDelays(onsets(caller: [2...4], agent: [4.8...6]), [0.8])
  }

  func testAGreetingIsNotATurn() {
    assertDelays(onsets(caller: [3...4], agent: [1...2, 5...6]), [nil, 1.0])
  }

  func testPausesInsideTheQuestionCountFromItsEnd() {
    assertDelays(onsets(caller: [1...2, 2.7...3.5], agent: [4...5]), [0.5])
  }

  func testPausesInsideTheReplyAreNotNewTurns() {
    assertDelays(onsets(caller: [1...2], agent: [3...4, 4.4...5]), [1.0])
  }

  func testAClickAfterTheQuestionDoesNotMoveItsEnd() {
    assertDelays(onsets(caller: [1...2, 2.5...2.52], agent: [3...4]), [1.0])
  }

  func testEchoOfTheAgentIsNotACallerTurn() {
    assertDelays(onsets(caller: [1...2, 3.2...3.9], agent: [3...4, 6...7]), [1.0, nil])
  }

  func testABargeInShorterThanTheReplyIsATurnOnceInterrupted() {
    assertDelays(onsets(caller: [1...2, 3.5...3.9], agent: [3...4, 4.7...5], interruptedAt: 4), [1.0, 0.8])
  }

  func testALongSilenceBeforeTheAgentSpeaksUpIsNotMeasured() {
    assertDelays(onsets(caller: [0.5...1], agent: [11.5...12]), [nil])
  }

  func testASteadyNoiseIsNotSpeech() {
    assertDelays(onsets(caller: [2...3], agent: [3.6...4], noise: -42), [0.6])
  }

  func testLevelsOfSampleBuffers() throws {
    for format in [AVAudioCommonFormat.pcmFormatFloat32, .pcmFormatInt16] {
      let audioFormat = try XCTUnwrap(
        AVAudioFormat(commonFormat: format, sampleRate: 48_000, channels: 1, interleaved: false))
      let buffer = try XCTUnwrap(AVAudioPCMBuffer(pcmFormat: audioFormat, frameCapacity: 480))
      XCTAssertEqual(AudioLevel.decibels(of: buffer), AudioLevel.silence)
      buffer.frameLength = 480
      for index in 0..<480 {
        buffer.floatChannelData?[0][index] = 0.1
        buffer.int16ChannelData?[0][index] = 3277
      }
      XCTAssertEqual(AudioLevel.decibels(of: buffer), -20, accuracy: 0.01)
    }
  }
}
