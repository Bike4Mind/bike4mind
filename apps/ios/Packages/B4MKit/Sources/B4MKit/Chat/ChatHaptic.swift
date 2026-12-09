import Foundation

/// When a chat turn is worth a haptic tick. The vocabulary itself is `Haptic`.
public enum ChatHaptic {
  /// The tick (if any) for a turn moving from `old` to `new`. `old == nil` means the turn just appeared.
  public static func transition(from old: QuestTurn?, to new: QuestTurn) -> Haptic? {
    let wasTerminal = old?.status?.isTerminal ?? false
    let isTerminal = new.status?.isTerminal ?? false
    if isTerminal && !wasTerminal {
      return new.isFailed ? .failed : .finished
    }
    if new.kind == .error && old?.kind != .error {
      return .failed
    }
    if new.pendingAction != nil && new.pendingAction != old?.pendingAction {
      return .needsAttention
    }
    if new.status == .running && old?.status != .running {
      return .started
    }
    return nil
  }
}
