import SwiftUI

/// The app's haptic vocabulary. Deciding WHEN to tick lives in pure mappers so it is testable; the
/// view only plays `feedback`.
public enum Haptic: Hashable, Sendable {
  /// A deliberate user action landed: send, retry, opening the drawer.
  case tap
  /// The reply started working.
  case started
  /// A tool is waiting on the user's approval.
  case needsAttention
  case finished
  case failed

  public var feedback: SensoryFeedback {
    switch self {
    case .tap, .started: .impact(weight: .light)
    case .needsAttention: .warning
    case .finished: .success
    case .failed: .error
    }
  }

  /// The tick (if any) for a generation moving from `old` to `new`. A nil `old` means the phase was
  /// never observed this launch (`GenerationTracker` resumed the row), so its first status is not news;
  /// an already-terminal `old` has ticked once already. A cancel is silent.
  public static func generation(from old: GenerationPhase?, to new: GenerationPhase) -> Haptic? {
    guard let old, !old.isTerminal else { return nil }
    switch new {
    case .succeeded: return .finished
    case .failed: return .failed
    case .queued, .running, .cancelled: return nil
    }
  }

  /// The tick (if any) for an approval card moving from `old` to `new`: the answer landing, or the
  /// server refusing it. Clearing the card (nil) is silent, and so is an approval that was replaced,
  /// lapsed or answered elsewhere: chat shows those as a settled card, Brief clears it.
  public static func approval(from old: ApprovalCardState?, to new: ApprovalCardState?) -> Haptic? {
    switch new {
    case .answered:
      if case .answered = old { return nil }
      return .finished
    case .failed(.replaced), .failed(.expired), .failed(.alreadyResolved):
      return nil
    case .failed:
      if case .failed = old { return nil }
      return .failed
    case .open, .submitting, nil:
      return nil
    }
  }
}

/// A haptic to play, with a sequence number so two identical ticks in a row still change the value
/// SwiftUI's `sensoryFeedback(trigger:)` watches.
public struct HapticTrigger: Hashable, Sendable {
  public let haptic: Haptic
  public let sequence: Int

  public init(haptic: Haptic, sequence: Int) {
    self.haptic = haptic
    self.sequence = sequence
  }
}
