import B4MKit
import SwiftUI

/// The Lakes list, pushed from the drawer or a `/lakes` link.
struct LakesView: View {
  var body: some View {
    Color.clear
      .background(Tokens.Palette.background)
      .navigationTitle("Lakes")
      .navigationBarTitleDisplayMode(.inline)
  }
}
