import B4MKit
import PDFKit
import QuickLook
import SwiftUI

/// Opens one lake file: markdown and text inline, images zoomable, PDFs in PDFKit, anything else through
/// Quick Look or the share sheet.
struct LakeFileView: View {
  let lakeID: String
  let file: LakeFile
  let api: any LakesAPI
  @State private var model: LakeFileViewModel?

  var body: some View {
    Group {
      if let model {
        LakeFileContent(model: model)
      } else {
        Color.clear
      }
    }
    .background(Tokens.Palette.background)
    .navigationTitle(file.fileName)
    .navigationBarTitleDisplayMode(.inline)
    .task {
      if model == nil { model = LakeFileViewModel(lakeID: lakeID, file: file, api: api) }
    }
  }
}

private struct LakeFileContent: View {
  let model: LakeFileViewModel
  private let downloader = LakeFileDownloader()

  @State private var localURL: URL?
  @State private var preview: (text: String, truncated: Bool)?
  @State private var pdf: PDFDocument?
  @State private var localError: String?
  @State private var imageRetried = false
  @State private var imageFailed = false
  @State private var quickLook: URL?
  @State private var sharing: URL?
  @State private var shareError: String?
  @State private var onScreen = false

  var body: some View {
    content
      .task { await model.load() }
      .toolbar {
        if case .ready = model.phase {
          ToolbarItem(placement: .topBarTrailing) {
            Button {
              Task { await share() }
            } label: {
              Image(systemName: "square.and.arrow.up")
            }
            .accessibilityLabel("Share")
            .accessibilityIdentifier("lake-file-share-btn")
          }
        }
      }
      .quickLookPreview($quickLook)
      .sheet(isPresented: Binding(get: { sharing != nil }, set: { if !$0 { sharing = nil } })) {
        if let sharing { ActivitySheet(file: sharing) }
      }
      .alert(
        "Couldn't share this file",
        isPresented: Binding(get: { shareError != nil }, set: { if !$0 { shareError = nil } })
      ) {
        Button("OK", role: .cancel) {}
      } message: {
        Text(shareError ?? "")
      }
      // File content is untrusted: only web links open, never tel:, sms: or other app schemes.
      .environment(
        \.openURL,
        OpenURLAction { url in
          TranscriptLinkPolicy.webPage(for: url).map { OpenURLAction.Result.systemAction($0) } ?? .discarded
        }
      )
      .onAppear {
        onScreen = true
        downloader.removeFiles(except: model.file.id)
      }
      .onDisappear {
        onScreen = false
        removeLocalCopyIfUnused()
      }
      .onChange(of: quickLook) { removeLocalCopyIfUnused() }
      .onChange(of: sharing) { removeLocalCopyIfUnused() }
  }

  /// Quick Look and the share sheet still read the local copy while they are up, so it goes once both close.
  /// A full-screen Quick Look can close before this view reappears, so the next appearance downloads again.
  private func removeLocalCopyIfUnused() {
    guard !onScreen, quickLook == nil, sharing == nil else { return }
    downloader.removeFiles(fileID: model.file.id)
    localURL = nil
  }

  @ViewBuilder
  private var content: some View {
    switch model.phase {
    case .loading:
      ProgressView()
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .accessibilityIdentifier("lake-file-loading")
    case .processing:
      ContentUnavailableView {
        Label("Still processing", systemImage: "hourglass")
      } description: {
        Text("This file is still being checked. Try again in a moment.")
      } actions: {
        Button("Try Again") { Task { await model.refreshURL() } }
          .buttonStyle(.borderedProminent)
          .accessibilityIdentifier("lake-file-processing-retry-btn")
      }
    case .blocked:
      ContentUnavailableView(
        "This file can't be opened", systemImage: "exclamationmark.shield",
        description: Text("It didn't pass the safety check."))
    case .unscanned:
      ContentUnavailableView(
        "This file can't be opened", systemImage: "exclamationmark.shield",
        description: Text("It was added before files were safety-checked, so it can't be downloaded."))
    case .failed(let error):
      failure(error.message) { await model.load() }
    case .ready(let kind, let url):
      ready(kind: kind, url: url)
    }
  }

  @ViewBuilder
  private func ready(kind: LakeFileKind, url: URL) -> some View {
    // The image viewer buffers the whole body, so an image over the download cap takes the capped Quick Look path.
    if kind == .image, !imageFailed, model.file.fileSize <= LakeFileDownloader.maxDownloadBytes {
      ZoomableImageView(
        url: url, label: model.file.fileName, onLoaded: {},
        onFailure: {
          // One refetch covers an expired URL. A re-signed URL inside the signing window is identical, so
          // nothing would reload it: that, or a second failure, falls back to Quick Look and share.
          guard !imageRetried else {
            imageFailed = true
            return
          }
          imageRetried = true
          await model.refreshURL()
          if case .ready(_, let fresh) = model.phase, fresh == url { imageFailed = true }
        }
      )
      .accessibilityIdentifier("lake-file-image")
    } else if let localError {
      failure(localError) { await fetchLocal(kind: kind) }
    } else if localURL == nil {
      ProgressView()
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .task { await fetchLocal(kind: kind) }
    } else {
      local(kind: kind)
    }
  }

  @ViewBuilder
  private func local(kind: LakeFileKind) -> some View {
    switch kind {
    case .markdown:
      ScrollView {
        VStack(alignment: .leading, spacing: Tokens.Spacing.m) {
          ForEach(Array(MarkdownBlock.split(preview?.text ?? "").enumerated()), id: \.offset) { _, block in
            MarkdownBlockView(block: block)
          }
          truncationNote
        }
        .padding(Tokens.Spacing.m)
      }
      .accessibilityIdentifier("lake-file-markdown")
    case .text:
      ScrollView {
        VStack(alignment: .leading, spacing: Tokens.Spacing.m) {
          Text(preview?.text ?? "")
            .font(.system(.footnote, design: .monospaced))
            .foregroundStyle(Tokens.Palette.primaryText)
            .textSelection(.enabled)
            .frame(maxWidth: .infinity, alignment: .leading)
          truncationNote
        }
        .padding(Tokens.Spacing.m)
      }
      .accessibilityIdentifier("lake-file-text")
    case .pdf:
      if let pdf {
        PDFKitView(document: pdf).accessibilityIdentifier("lake-file-pdf")
      } else {
        unsupported
      }
    case .image, .other:
      unsupported
    }
  }

  @ViewBuilder
  private var truncationNote: some View {
    if preview?.truncated == true {
      Text("Showing the first 2 MB. Share the file to see all of it.")
        .font(Tokens.Typography.caption)
        .foregroundStyle(Tokens.Palette.secondaryText)
    }
  }

  private var unsupported: some View {
    ContentUnavailableView {
      Label("No preview", systemImage: "doc")
    } description: {
      Text("Open it with Quick Look or share it to another app.")
    } actions: {
      Button("Quick Look") { quickLook = localURL }
        .buttonStyle(.borderedProminent)
        .accessibilityIdentifier("lake-file-quicklook-btn")
      Button("Share") { sharing = localURL }
        .accessibilityIdentifier("lake-file-open-share-btn")
    }
  }

  private func failure(_ message: String, retry: @escaping () async -> Void) -> some View {
    ContentUnavailableView {
      Label("Couldn't open this file", systemImage: "wifi.exclamationmark")
    } description: {
      Text(message)
    } actions: {
      Button("Try Again") { Task { await retry() } }
        .buttonStyle(.borderedProminent)
        .accessibilityIdentifier("lake-file-retry-btn")
    }
  }

  private func fetchLocal(kind: LakeFileKind) async {
    localError = nil
    do {
      let url = try await model.downloadFile(using: downloader)
      switch kind {
      case .markdown, .text:
        preview = try await Task.detached { try LakeFileDownloader.previewText(contentsOf: url) }.value
      case .pdf:
        pdf = await Task.detached { PDFHandle(document: PDFDocument(url: url)) }.value.document
      case .image, .other: break
      }
      localURL = url
    } catch is CancellationError {
      return
    } catch LakeFileDownloadError.notReady {
      await model.refreshURL()
    } catch {
      localError = Self.message(for: error)
    }
  }

  private static func message(for error: Error) -> String {
    if case LakeFileDownloadError.tooLarge = error {
      return "This file is too large to open on this device."
    }
    return "The download didn't finish. Check your connection and try again."
  }

  private func share() async {
    if let localURL {
      sharing = localURL
      return
    }
    do {
      let url = try await model.downloadFile(using: downloader)
      localURL = url
      sharing = url
    } catch is CancellationError {
      return
    } catch {
      shareError = Self.message(for: error)
    }
  }
}

/// Carries a parsed document off the detached parse task. Only that task touches it until it is handed over.
private struct PDFHandle: @unchecked Sendable {
  let document: PDFDocument?
}

private struct PDFKitView: UIViewRepresentable {
  let document: PDFDocument

  func makeUIView(context: Context) -> PDFView {
    let view = PDFView()
    view.autoScales = true
    view.document = document
    return view
  }

  func updateUIView(_ view: PDFView, context: Context) {
    if view.document !== document { view.document = document }
  }
}
