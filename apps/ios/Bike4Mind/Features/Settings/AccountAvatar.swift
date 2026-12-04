import SwiftUI

/// The signed-in account as a circle with its initial, or a generic person symbol when the token carries no
/// name. Shared by the home profile button and the Settings header so the two always match.
struct AccountAvatar: View {
  let initial: String?
  let diameter: CGFloat
  @ScaledMetric private var scaledDiameter: CGFloat

  init(initial: String?, diameter: CGFloat) {
    self.initial = initial
    self.diameter = diameter
    _scaledDiameter = ScaledMetric(wrappedValue: diameter, relativeTo: .title3)
  }

  /// Capped at 2x so an accessibility text size cannot push the name and email off a phone-width row.
  private var side: CGFloat { min(scaledDiameter, diameter * 2) }

  var body: some View {
    Group {
      if let initial {
        Text(initial)
          .font(.system(size: side * 0.45, weight: .semibold, design: .rounded))
          .foregroundStyle(.white)
          .frame(width: side, height: side)
          .background(Tokens.Palette.brand, in: Circle())
      } else {
        Image(systemName: "person.crop.circle")
          .resizable()
          .scaledToFit()
          .foregroundStyle(Tokens.Palette.brand)
          .frame(width: side, height: side)
      }
    }
    .accessibilityHidden(true)
  }
}
