import Foundation

public enum MediaAccessibility {
  /// A scrubber position as VoiceOver should read it, e.g. "0:12 of 1:30". Hours appear only once the
  /// duration reaches one; an unknown or empty duration reads "0:00".
  public static func positionValue(seconds: Double, duration: Double) -> String {
    guard duration.isFinite, duration > 0 else { return "0:00" }
    let position = seconds.isFinite ? min(max(seconds, 0), duration) : 0
    let showHours = duration >= 3_600
    return "\(clock(position, showHours: showHours)) of \(clock(duration, showHours: showHours))"
  }

  private static func clock(_ seconds: Double, showHours: Bool) -> String {
    // Int(_:) traps at or past 2^63, which a corrupt but finite duration can reach.
    let total = seconds < Double(Int.max) ? Int(seconds.rounded(.down)) : Int.max
    let hours = total / 3_600
    let minutes = (total % 3_600) / 60
    let secs = total % 60
    if showHours {
      return "\(hours):\(twoDigits(minutes)):\(twoDigits(secs))"
    }
    return "\(total / 60):\(twoDigits(secs))"
  }

  private static func twoDigits(_ value: Int) -> String {
    value < 10 ? "0\(value)" : "\(value)"
  }
}
