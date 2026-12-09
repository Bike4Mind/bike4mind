import B4MKit
import SwiftUI

/// The leading drawer over the start-of-chat home: opened by the home menu button or a drag from the left
/// edge, closed by a scrim tap or a leftward drag. Every row routes through `AppNavigator`, whose `apply`
/// closes the drawer, so a row never has to dismiss it by hand.
struct HomeDrawer: View {
  @Environment(AppServices.self) private var services
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  /// Horizontal finger travel of the drag in flight; zero when idle.
  @State private var dragOffset: CGFloat = 0

  private static let widthFraction: CGFloat = 0.85
  private static let edgeGrabWidth: CGFloat = 20
  private static let commitFraction: CGFloat = 0.3

  var body: some View {
    GeometryReader { proxy in
      let width = proxy.size.width * Self.widthFraction
      let progress = openFraction(width: width)
      ZStack(alignment: .leading) {
        if progress > 0 {
          // A dimming scrim reads as black over content in both appearances, so it skips the palette.
          Color.black.opacity(0.4 * progress)
            .ignoresSafeArea()
            .contentShape(Rectangle())
            .onTapGesture { setOpen(false) }
            .gesture(dragGesture(width: width))
            .accessibilityLabel("Close menu")
            .accessibilityAddTraits(.isButton)
            .accessibilityIdentifier("home-drawer-scrim")
          NotebookSidebarList(recents: services.sessionsModel)
            .frame(width: width)
            .frame(maxHeight: .infinity)
            .background(Tokens.Palette.sidebar.ignoresSafeArea())
            .offset(x: -width * (1 - progress))
            .gesture(dragGesture(width: width))
            .accessibilityElement(children: .contain)
            .accessibilityAddTraits(.isModal)
            .accessibilityIdentifier("home-drawer")
        }
        // Kept in the tree for the whole opening drag: swapping it out mid-gesture would cancel the drag.
        if canOpenByEdgeDrag && !services.navigator.isDrawerOpen {
          Color.clear
            .frame(width: Self.edgeGrabWidth)
            .frame(maxHeight: .infinity)
            .contentShape(Rectangle())
            .gesture(dragGesture(width: width))
        }
      }
      .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .leading)
      // Covers both the open/close `.animation` below and the drag-end `withAnimation`.
      .transaction { $0.animation = ReduceMotion.animation($0.animation, reduceMotion: reduceMotion) }
    }
    .animation(.snappy(duration: 0.28), value: services.navigator.isDrawerOpen)
    .sensoryFeedback(Haptic.tap.feedback, trigger: services.navigator.isDrawerOpen) { old, new in !old && new }
  }

  /// The edge grab strip would sit on top of pushed screens, where the left edge belongs to Back.
  private var canOpenByEdgeDrag: Bool {
    services.navigator.sessionPath.isEmpty
  }

  private func openFraction(width: CGFloat) -> CGFloat {
    let base: CGFloat = services.navigator.isDrawerOpen ? 1 : 0
    return min(1, max(0, base + dragOffset / width))
  }

  private func setOpen(_ isOpen: Bool) {
    services.navigator.isDrawerOpen = isOpen
  }

  private func dragGesture(width: CGFloat) -> some Gesture {
    DragGesture(minimumDistance: 10)
      .onChanged { value in dragOffset = value.translation.width }
      .onEnded { value in
        let travelled = value.predictedEndTranslation.width
        let isOpen = services.navigator.isDrawerOpen
        withAnimation(.snappy(duration: 0.28)) {
          dragOffset = 0
          if isOpen {
            if travelled < -width * Self.commitFraction { setOpen(false) }
          } else if travelled > width * Self.commitFraction {
            setOpen(true)
          }
        }
      }
  }
}
