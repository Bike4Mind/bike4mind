import SwiftUI

/// Drops movement animations when the user has Reduce Motion on, so a transition lands in its final state.
/// Fades are fine under Reduce Motion, so prefer routing only slides, scales and springs through this; applied to a
/// container's transaction it also drops any fade driven by the same change.
public enum ReduceMotion {
  public static func animation(_ base: Animation?, reduceMotion: Bool) -> Animation? {
    reduceMotion ? nil : base
  }
}
