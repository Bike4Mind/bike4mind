import SwiftUI
import UIKit

/// A whole conversation as plain text, ready to hand to the share sheet.
struct TranscriptShare: Identifiable {
  let id = UUID()
  let title: String
  let text: String
}

/// The system share sheet for a transcript. `ShareLink` needs its item before the tap, and the export has to
/// fetch every page first, so the sheet is presented after the fetch with the title as the mail subject.
struct TranscriptShareSheet: UIViewControllerRepresentable {
  let share: TranscriptShare

  func makeUIViewController(context: Context) -> UIActivityViewController {
    UIActivityViewController(activityItems: [TranscriptActivityItem(share: share)], applicationActivities: nil)
  }

  func updateUIViewController(_ controller: UIActivityViewController, context: Context) {}
}

private final class TranscriptActivityItem: NSObject, UIActivityItemSource {
  private let share: TranscriptShare

  init(share: TranscriptShare) {
    self.share = share
  }

  func activityViewControllerPlaceholderItem(_ controller: UIActivityViewController) -> Any {
    share.text
  }

  func activityViewController(
    _ controller: UIActivityViewController, itemForActivityType activityType: UIActivity.ActivityType?
  ) -> Any? {
    share.text
  }

  func activityViewController(
    _ controller: UIActivityViewController, subjectForActivityType activityType: UIActivity.ActivityType?
  ) -> String {
    share.title
  }
}
