import AVFAudio
import Foundation

/// Measures how long the caller waits for the agent: from the end of the last loud microphone buffer to the first loud
/// agent buffer. Fed with audio levels from the capture and playback taps, with times from one monotonic clock.
///
/// It estimates speech from loudness alone, so a quiet last syllable or a noisy room moves the start by some tens of
/// milliseconds. The agent tap sits before playback: output latency, large on Bluetooth, is not included.
public struct TurnDelayMeter: Sendable {
  public struct Onset: Equatable, Sendable {
    /// `nil` when no caller turn came before this agent audio, or the caller was still talking.
    public let delay: TimeInterval?
  }

  private static let agentThreshold = -50.0
  private static let speechMarginOverNoise = 12.0
  private static let quietestNoiseFloor = -65.0
  /// How fast the noise floor follows a room that got louder, in dB per second. It falls at once.
  private static let noiseFloorRise = 3.0
  /// Shorter sounds are clicks and breaths, not speech.
  private static let minimumSpeech = 0.1
  private static let pauseWithinSpeech = 0.2
  /// Silence that separates two agent replies, as opposed to a pause between its sentences.
  private static let silenceBetweenReplies = 0.6
  private static let silenceAfterInterruption = 0.2
  /// A longer wait is the agent speaking up on its own, not an answer.
  private static let longestAnswer = 10.0

  private var noiseFloor = -50.0
  private var loudDuration = 0.0
  private var lastLoud: TimeInterval?
  private var agentLastAudible: TimeInterval?
  /// When the caller's current turn ended, as far as is known.
  private var turnEnd: TimeInterval?
  /// Speech over the agent. It may be the agent's own echo, so it counts only once the provider reports an interruption.
  private var overlapEnd: TimeInterval?
  private var wasInterrupted = false

  public init() {}

  /// `time` is when the buffer of `duration` seconds was delivered, which is about when its last sample was recorded.
  public mutating func microphone(level: Double, duration: TimeInterval, at time: TimeInterval) {
    let isLoud = level > max(noiseFloor, Self.quietestNoiseFloor) + Self.speechMarginOverNoise
    noiseFloor = max(min(level, noiseFloor + Self.noiseFloorRise * duration), Self.quietestNoiseFloor)
    guard isLoud else { return }

    if let lastLoud, time - lastLoud <= Self.pauseWithinSpeech {
      loudDuration += duration
    } else {
      loudDuration = duration
    }
    lastLoud = time
    guard loudDuration >= Self.minimumSpeech else { return }

    if isAgentAudible(at: time), !wasInterrupted {
      overlapEnd = time
    } else {
      turnEnd = time
    }
  }

  /// Returns a value when this buffer is the first audible one of a reply.
  public mutating func agent(level: Double, at time: TimeInterval) -> Onset? {
    guard level > Self.agentThreshold else { return nil }
    let isContinuing = isAgentAudible(at: time)
    agentLastAudible = time
    guard !isContinuing else { return nil }
    defer {
      turnEnd = nil
      overlapEnd = nil
      wasInterrupted = false
    }
    guard let turnEnd else { return Onset(delay: nil) }
    let isCallerStillTalking = lastLoud.map { time - $0 < 0.05 } ?? false
    let delay = time - turnEnd
    guard !isCallerStillTalking, delay <= Self.longestAnswer else { return Onset(delay: nil) }
    return Onset(delay: delay)
  }

  public mutating func interrupted() {
    wasInterrupted = true
    turnEnd = turnEnd ?? overlapEnd
  }

  private func isAgentAudible(at time: TimeInterval) -> Bool {
    guard let agentLastAudible else { return false }
    return time - agentLastAudible < (wasInterrupted ? Self.silenceAfterInterruption : Self.silenceBetweenReplies)
  }
}

/// Loudness of a PCM buffer's first channel in dB relative to full scale. Cheap enough for an audio callback.
public enum AudioLevel {
  public static let silence = -160.0

  public static func decibels(of buffer: AVAudioPCMBuffer) -> Double {
    let count = Int(buffer.frameLength)
    guard count > 0 else { return silence }
    var sum = 0.0
    let stride = buffer.stride
    if let samples = buffer.floatChannelData?[0] {
      for index in 0..<count {
        let sample = Double(samples[index * stride])
        sum += sample * sample
      }
    } else if let samples = buffer.int16ChannelData?[0] {
      for index in 0..<count {
        let sample = Double(samples[index * stride]) / 32768
        sum += sample * sample
      }
    } else {
      return silence
    }
    guard sum > 0 else { return silence }
    return max(silence, 10 * log10(sum / Double(count)))
  }
}
