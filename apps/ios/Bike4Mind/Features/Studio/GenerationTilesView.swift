import B4MKit
import SwiftUI

/// A strip of what Studio is making right now: progress while it runs, the result or the reason once it settles.
struct GenerationTilesView: View {
  let tracker: GenerationTracker
  /// "Use these settings": loads a generation's kind, model, prompt and values back into the create bar.
  var settings: StudioCreateViewModel?
  /// Share and save for a finished generation.
  var exporter: MediaExportPresenter?
  /// Opens a finished generation's saved file (by Files id) in the media detail.
  var onOpen: ((String) -> Void)?
  @State private var cancelError: String?

  var body: some View {
    if !tracker.generations.isEmpty {
      VStack(alignment: .leading, spacing: Tokens.Spacing.xs) {
        ScrollView(.horizontal, showsIndicators: false) {
          HStack(spacing: Tokens.Spacing.s) {
            ForEach(tracker.generations) { generation in
              GenerationTile(
                generation: generation, summary: settings?.summary(of: generation.handle, spoken: true),
                exporter: exporter,
                onOpen: generation.resultFileID.flatMap { fileID in onOpen.map { open in { open(fileID) } } },
                onUseSettings: settings.map { create in { Task { await create.use(settingsOf: generation.handle) } } }
              ) {
                Task {
                  do { try await tracker.cancel(generation.id) } catch { cancelError = "Couldn't cancel this one." }
                }
              } onDismiss: {
                tracker.dismiss(generation.id)
              }
            }
          }
          .padding(.horizontal, Tokens.Spacing.m)
        }
        if let cancelError {
          Text(cancelError)
            .font(Tokens.Typography.meta)
            .foregroundStyle(Tokens.Palette.destructive)
            .padding(.horizontal, Tokens.Spacing.m)
        }
      }
      .padding(.vertical, Tokens.Spacing.s)
      .background(.bar)
      .accessibilityIdentifier("studio-generations")
      .sensoryFeedback(trigger: tracker.completionTrigger) { _, trigger in trigger?.haptic.feedback }
    }
  }
}

private struct GenerationTile: View {
  let generation: TrackedGeneration
  /// The values it was made with that differ from the model defaults, units spelled out: it titles a context-menu
  /// section, which UIKit builds from the string alone, so an accessibilityLabel on it would never reach VoiceOver.
  let summary: String?
  let exporter: MediaExportPresenter?
  /// Set once it succeeded with a saved file.
  let onOpen: (() -> Void)?
  let onUseSettings: (() -> Void)?
  let onCancel: () -> Void
  let onDismiss: () -> Void

  /// Nil when it was made with changed values but its model's controls are not loaded to label them (another kind's
  /// list, or a model since removed): "Model defaults" would be wrong there.
  private var settingsHeader: String? {
    if let summary { return summary }
    return generation.handle.params?.isEmpty ?? true ? "Model defaults" : nil
  }

  private func useSettingsButton(_ action: @escaping () -> Void) -> some View {
    Button("Use these settings", systemImage: "slider.horizontal.3", action: action)
      .accessibilityIdentifier("studio-generation-use-settings")
  }

  @ScaledMetric(relativeTo: .caption) private var scaledSide: CGFloat = 76
  private var side: CGFloat { min(scaledSide, 152) }
  @State private var showsFailure = false
  @Environment(\.accessibilityReduceMotion) private var reduceMotion

  var body: some View {
    VStack(alignment: .leading, spacing: Tokens.Spacing.xs) {
      ZStack {
        RoundedRectangle(cornerRadius: Tokens.Radius.md, style: .continuous)
          .fill(Tokens.Palette.groupedBackground)
        preview
          .id(phaseStage)
          .transition(.opacity.combined(with: .scale(scale: 0.9)))
      }
      .animation(reduceMotion ? nil : .smooth(duration: 0.25), value: phaseStage)
      .frame(width: side, height: side)
      .clipShape(RoundedRectangle(cornerRadius: Tokens.Radius.md, style: .continuous))
      .overlay(alignment: .topTrailing) { cornerButton }
      Text(generation.handle.prompt)
        .font(Tokens.Typography.meta)
        .foregroundStyle(Tokens.Palette.secondaryText)
        .lineLimit(1)
        .frame(width: side, alignment: .leading)
    }
    .contentShape(Rectangle())
    .onTapGesture {
      if case .failed = generation.phase { showsFailure = true }
      if generation.phase == .succeeded { onOpen?() }
    }
    .contextMenu {
      if let exporter, let item = finishedItem {
        MediaExportButtons(item: item, presenter: exporter)
      }
      // A generation saved before settings were recorded has no model or values to restore.
      if let onUseSettings, generation.handle.modelID != nil {
        if let settingsHeader {
          Section(settingsHeader) { useSettingsButton(onUseSettings) }
        } else {
          useSettingsButton(onUseSettings)
        }
      }
    }
    .alert("Couldn't create this", isPresented: $showsFailure) {
      Button("OK", role: .cancel) {}
    } message: {
      if case .failed(let failure) = generation.phase { Text(failure.message) }
    }
    .accessibilityElement(children: .contain)
    .accessibilityLabel("\(generation.handle.kind.title): \(generation.handle.prompt), \(statusText)")
    .accessibilityHint(onOpen == nil ? "" : "Opens it full screen")
    .accessibilityAddTraits(onOpen == nil ? [] : .isButton)
    .accessibilityIdentifier("studio-generation-\(generation.id)")
  }

  /// The finished file as a gallery item, so it shares and saves like one. Its signed URL is fresh and carries no
  /// recorded expiry, so it is trusted until the download fails.
  private var finishedItem: MediaItem? {
    guard case .succeeded = generation.phase, let url = generation.resultURLs.first else { return nil }
    return MediaItem(
      id: generation.id, kind: generation.handle.kind.mediaKind, fileName: url.lastPathComponent, mimeType: "",
      createdAt: generation.handle.startedAt,
      url: url, prompt: generation.handle.prompt)
  }

  @ViewBuilder
  private var preview: some View {
    switch generation.phase {
    case .queued:
      ProgressView()
    case .running(let progress):
      if let progress {
        ProgressView(value: min(max(progress, 0), 1)).progressViewStyle(.circular)
      } else {
        ProgressView()
      }
    case .succeeded:
      if generation.handle.kind == .image, let url = generation.resultURLs.first {
        CachedThumbnail(url: url) { _ in symbol(doneSymbol) }
      } else {
        symbol(doneSymbol)
      }
    case .failed:
      symbol("exclamationmark.triangle").foregroundStyle(Tokens.Palette.warning)
    case .cancelled:
      symbol("xmark.circle")
    }
  }

  @ViewBuilder
  private var cornerButton: some View {
    if generation.phase.isTerminal {
      button("xmark", label: "Dismiss", action: onDismiss)
    } else if (generation.handle.kind != .scene && generation.handle.kind != .image) || generation.phase == .queued {
      button("stop.fill", label: "Cancel", action: onCancel)
    }
  }

  private func button(_ symbol: String, label: String, action: @escaping () -> Void) -> some View {
    Button(action: action) {
      Image(systemName: symbol)
        .font(.caption2.weight(.bold))
        .padding(5)
        .background(.ultraThinMaterial, in: Circle())
    }
    .padding(2)
    .frame(minWidth: 44, minHeight: 44, alignment: .topTrailing)
    .accessibilityLabel(label)
  }

  private var doneSymbol: String {
    switch generation.handle.kind {
    case .image: "photo"
    case .video: "play.rectangle.fill"
    case .music: "waveform"
    case .scene: "music.note.tv"
    }
  }

  private func symbol(_ name: String) -> some View {
    Image(systemName: name).font(.title2).foregroundStyle(Tokens.Palette.secondaryText)
  }

  private enum PhaseStage { case queued, running, succeeded, failed, cancelled }

  /// The phase without its progress value, so progress ticks update in place and only a stage change animates.
  private var phaseStage: PhaseStage {
    switch generation.phase {
    case .queued: .queued
    case .running: .running
    case .succeeded: .succeeded
    case .failed: .failed
    case .cancelled: .cancelled
    }
  }

  private var statusText: String {
    switch generation.phase {
    case .queued: "Queued"
    case .running: "In progress"
    case .succeeded: "Done"
    case .failed(let failure): failure.message
    case .cancelled: "Cancelled"
    }
  }
}
