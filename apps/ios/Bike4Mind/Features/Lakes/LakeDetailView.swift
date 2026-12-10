import B4MKit
import SwiftUI

/// One lake's files, pushed from the Lakes list or opened by a `/lakes/<id>` link (which carries only the id,
/// so the title is fetched separately).
struct LakeDetailView: View {
  let lakeID: String
  @Environment(AppServices.self) private var services
  @State private var model: LakeFilesViewModel?
  @State private var lakeName: String?

  var body: some View {
    Group {
      if let model {
        LakeFilesScreen(model: model, api: services.lakes)
      } else {
        Color.clear
      }
    }
    .background(Tokens.Palette.background)
    .navigationTitle(lakeName ?? "Lake")
    .navigationBarTitleDisplayMode(.inline)
    .task {
      if model == nil { model = LakeFilesViewModel(lakeID: lakeID, api: services.lakes) }
      if lakeName == nil { lakeName = try? await services.lakes.lake(id: lakeID).name }
    }
  }
}

private struct LakeFilesScreen: View {
  let model: LakeFilesViewModel
  let api: any LakesAPI
  /// Pushed with `navigationDestination(item:)`: the shell's stack is bound to a typed `SessionsDestination`
  /// path, so a `NavigationLink(value:)` of another type has nowhere to go.
  @State private var openFile: LakeFile?

  var body: some View {
    content
      .navigationDestination(item: $openFile) { file in
        LakeFileView(lakeID: model.lakeID, file: file, api: api)
      }
      .task { await model.load() }
      .refreshable { await model.refresh() }
  }

  @ViewBuilder
  private var content: some View {
    switch (model.state, model.files.isEmpty) {
    case (.idle, true), (.loading, true):
      ProgressView()
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .accessibilityIdentifier("lake-files-loading")
    case (.failed(.forbidden), true):
      ContentUnavailableView(
        "Data lakes are not available for this account", systemImage: "drop",
        description: Text("Ask an admin to turn data lakes on."))
    case (.failed(.notFound), true):
      ContentUnavailableView(
        "This lake isn't available", systemImage: "drop",
        description: Text("It may have been deleted, or it isn't shared with you."))
    case (.failed(let error), true):
      ContentUnavailableView {
        Label("Couldn't load files", systemImage: "wifi.exclamationmark")
      } description: {
        Text(error.message)
      } actions: {
        Button("Try Again") { Task { await model.refresh() } }
          .buttonStyle(.borderedProminent)
          .accessibilityIdentifier("lake-files-retry-btn")
      }
    case (.loaded, true):
      ContentUnavailableView(
        "No files yet", systemImage: "doc",
        description: Text("Files added to this lake will appear here."))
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
        ForEach(model.files) { file in
          Button {
            openFile = file
          } label: {
            LakeFileRow(file: file)
          }
          .buttonStyle(.plain)
          .accessibilityIdentifier("lake-file-row-\(file.id)")
          .task { await model.loadMoreIfNeeded(currentItem: file) }
        }
        if model.isLoadingMore {
          ProgressView().frame(maxWidth: .infinity).listRowSeparator(.hidden)
        }
        if let error = model.loadMoreError {
          InlineErrorBanner(message: error.message) { Task { await model.loadMore() } }
        }
      }
      .listRowBackground(Color.clear)
    }
    .listStyle(.plain)
    .scrollContentBackground(.hidden)
    .accessibilityIdentifier("lake-files-list")
  }
}

struct LakeFileRow: View {
  let file: LakeFile

  var body: some View {
    HStack(spacing: Tokens.Spacing.m) {
      Image(systemName: file.kind.symbolName)
        .font(.title3)
        .foregroundStyle(Tokens.Palette.brand)
        .frame(width: 32)
        .accessibilityHidden(true)
      VStack(alignment: .leading, spacing: Tokens.Spacing.xs) {
        Text(file.fileName)
          .font(Tokens.Typography.headline)
          .foregroundStyle(Tokens.Palette.primaryText)
          .lineLimit(2)
        Text(subtitle)
          .font(Tokens.Typography.caption)
          .foregroundStyle(Tokens.Palette.secondaryText)
      }
      Spacer(minLength: 0)
    }
    .padding(.vertical, Tokens.Spacing.s)
    .contentShape(Rectangle())
  }

  private var subtitle: String {
    let size = ByteCountFormatter.string(fromByteCount: Int64(file.fileSize), countStyle: .file)
    guard let createdAt = file.createdAt else { return size }
    return "\(size) \u{00B7} \(RelativeTime.describe(createdAt))"
  }
}

extension LakeFileKind {
  var symbolName: String {
    switch self {
    case .markdown: "doc.richtext"
    case .text: "doc.plaintext"
    case .image: "photo"
    case .pdf: "doc.text"
    case .other: "doc"
    }
  }
}
