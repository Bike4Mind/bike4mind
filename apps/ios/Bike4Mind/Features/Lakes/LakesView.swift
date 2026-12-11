import B4MKit
import SwiftUI

/// The Lakes list, pushed from the drawer or a `/lakes` link. Lists every lake the user can read, built-in
/// and read-only ones included.
struct LakesView: View {
  @Environment(AppServices.self) private var services
  @State private var model: LakesViewModel?

  var body: some View {
    Group {
      if let model {
        LakesListScreen(model: model) { lake in
          services.navigator.sessionPath.append(.lake(id: lake.id))
        }
      } else {
        Color.clear
      }
    }
    .background(Tokens.Palette.background)
    .navigationTitle("Lakes")
    .navigationBarTitleDisplayMode(.inline)
    .task {
      if model == nil { model = LakesViewModel(api: services.lakes) }
    }
  }
}

private struct LakesListScreen: View {
  let model: LakesViewModel
  let open: (LakeSummary) -> Void

  var body: some View {
    content
      .task { await model.load() }
      .refreshable { await model.refresh() }
  }

  @ViewBuilder
  private var content: some View {
    switch (model.state, model.lakes.isEmpty) {
    case (.idle, true), (.loading, true):
      ProgressView()
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .accessibilityIdentifier("lakes-loading")
    case (.failed(.forbidden), true):
      ContentUnavailableView(
        "Data lakes are not available for this account", systemImage: "drop",
        description: Text("Ask an admin to turn data lakes on."))
    case (.failed(let error), true):
      ContentUnavailableView {
        Label("Couldn't load lakes", systemImage: "wifi.exclamationmark")
      } description: {
        Text(error.message)
      } actions: {
        Button("Try Again") { Task { await model.refresh() } }
          .buttonStyle(.borderedProminent)
          .accessibilityIdentifier("lakes-retry-btn")
      }
    case (.loaded, true):
      ContentUnavailableView(
        "No lakes yet", systemImage: "drop",
        description: Text("Lakes you create or that are shared with you will appear here."))
    default:
      list
    }
  }

  private var list: some View {
    List {
      Group {
        if case .failed(let error) = model.state {
          InlineErrorBanner(message: error.message) { Task { await model.refresh() } }
        }
        ForEach(model.lakes) { lake in
          Button {
            open(lake)
          } label: {
            LakeRow(lake: lake)
          }
          .buttonStyle(.plain)
          .accessibilityIdentifier("lake-row-\(lake.id)")
        }
        if model.isTruncated {
          Text("Showing the first \(model.lakes.count) lakes. Open the rest on the web.")
            .font(Tokens.Typography.caption)
            .foregroundStyle(Tokens.Palette.secondaryText)
            .frame(maxWidth: .infinity)
            .listRowSeparator(.hidden)
            .accessibilityIdentifier("lakes-truncated-note")
        }
      }
      .listRowBackground(Color.clear)
    }
    .listStyle(.plain)
    .scrollContentBackground(.hidden)
    .accessibilityIdentifier("lakes-list")
  }
}

private struct LakeRow: View {
  let lake: LakeSummary

  var body: some View {
    HStack(spacing: Tokens.Spacing.m) {
      Image(systemName: "drop")
        .font(.title3)
        .foregroundStyle(Tokens.Palette.brand)
        .frame(width: 32)
        .accessibilityHidden(true)
      VStack(alignment: .leading, spacing: Tokens.Spacing.xs) {
        HStack(spacing: Tokens.Spacing.s) {
          Text(lake.name)
            .font(Tokens.Typography.headline)
            .foregroundStyle(Tokens.Palette.primaryText)
            .lineLimit(2)
          if lake.isBuiltIn {
            Text("Built-in")
              .font(Tokens.Typography.caption)
              .foregroundStyle(Tokens.Palette.secondaryText)
              .padding(.horizontal, Tokens.Spacing.s)
              .padding(.vertical, 2)
              .background(Capsule().strokeBorder(Tokens.Palette.divider))
          }
        }
        Text(lake.fileCount == 1 ? "1 file" : "\(lake.fileCount) files")
          .font(Tokens.Typography.caption)
          .foregroundStyle(Tokens.Palette.secondaryText)
      }
      Spacer(minLength: 0)
      Image(systemName: "chevron.right")
        .font(.footnote.weight(.semibold))
        .foregroundStyle(Tokens.Palette.secondaryText)
        .accessibilityHidden(true)
    }
    .padding(.vertical, Tokens.Spacing.s)
    .contentShape(Rectangle())
  }
}
