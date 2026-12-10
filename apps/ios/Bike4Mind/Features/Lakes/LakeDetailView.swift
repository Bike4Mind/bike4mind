import B4MKit
import SwiftUI

/// One lake's files, pushed from the Lakes list or opened by a `/lakes/<id>` link (which carries only the id).
struct LakeDetailView: View {
  let lakeID: String

  var body: some View {
    Color.clear
      .background(Tokens.Palette.background)
      .navigationBarTitleDisplayMode(.inline)
  }
}
