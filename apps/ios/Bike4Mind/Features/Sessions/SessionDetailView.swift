import B4MKit
import SwiftUI

/// One session's conversation: the stored transcript, live streaming replies and the composer.
/// All protocol and merge logic lives in `ChatViewModel`; this view only renders it.
struct SessionDetailView: View {
  let session: SessionSummary
  @Environment(AppServices.self) private var services
  @State private var showingHandoff = false

  var body: some View {
    ChatScreen(
      session: session, api: services.api, realtime: services.realtime, activities: services.questActivities,
      agentRuns: services.agentRuns, pendingActions: services.pendingActions,
      firstTurn: services.navigator.takeOpeningTurn(forSession: session.id), transcriptCache: services.transcriptCache
    )
    .toolbar {
      ToolbarItem(placement: .topBarTrailing) {
        Button("Open on another device", systemImage: "arrow.up.forward.app") { showingHandoff = true }
          .accessibilityIdentifier("session-handoff-open-btn")
      }
    }
    .sheet(isPresented: $showingHandoff) {
      SessionHandoffPicker(sessionID: session.id, client: services.sessionHandoff)
    }
  }
}

private struct ChatScreen: View {
  let session: SessionSummary
  @Environment(AppServices.self) private var services
  @State private var model: ChatViewModel
  /// The list row's name, or one looked up after load for a session opened by id (push, link, intent).
  @State private var title: String
  @FocusState private var composerFocused: Bool
  @State private var isRecordingVoice = false
  /// A web link tapped in the transcript, shown in the in-app browser.
  @State private var linkedPage: URL?
  /// Fetching the rest of the transcript for Copy or Share; non-nil while it runs.
  @State private var exportTask: Task<Void, Never>?
  @State private var transcriptShare: TranscriptShare?
  @State private var exportFailed = false
  @State private var copiedCount = 0

  init(
    session: SessionSummary, api: any B4MAPI, realtime: any RealtimeClient, activities: any QuestActivityTracking,
    agentRuns: any AgentRunStarting, pendingActions: any PendingActionAPI, firstTurn: QuestTurn?,
    transcriptCache: SettledTranscriptCache
  ) {
    self.session = session
    _title = State(initialValue: session.name)
    _model = State(
      initialValue: ChatViewModel(
        sessionID: session.id, api: api, realtime: realtime, title: session.name, activities: activities,
        agentRuns: agentRuns, pendingActions: pendingActions, firstTurn: firstTurn, transcriptCache: transcriptCache))
  }

  var body: some View {
    content
      .navigationTitle(title.isEmpty ? "Untitled" : title)
      .navigationBarTitleDisplayMode(.inline)
      .background(Tokens.Palette.background)
      .safeAreaInset(edge: .bottom) { composer }
      .toolbar {
        ToolbarItem(placement: .topBarTrailing) { transcriptMenu }
      }
      .sheet(item: $transcriptShare) { share in
        TranscriptShareSheet(share: share).presentationDetents([.medium, .large])
      }
      .alert("Couldn't load the whole conversation", isPresented: $exportFailed) {
        Button("OK", role: .cancel) {}
      } message: {
        Text("Nothing was copied or shared. Check your connection and try again.")
      }
      .sensoryFeedback(.success, trigger: copiedCount)
      .inAppSafari(url: $linkedPage)
      .environment(\.openWebPage, { linkedPage = $0 })
      .environment(\.approvalActions, approvalActions)
      .sheet(isPresented: $isRecordingVoice) {
        VoiceRecorderPanel(
          onTranscript: { text in
            model.draft = model.draft.isEmpty ? text : model.draft + " " + text
            isRecordingVoice = false
          },
          onCancel: { isRecordingVoice = false })
      }
      .task {
        await model.load()
        await resolveTitleIfNeeded()
      }
      .task { await model.listen() }
      .onDisappear {
        model.stop()
        exportTask?.cancel()
        exportTask = nil
      }
      .onChange(of: model.turns) { _, turns in
        services.chatTurnsChanged(sessionID: session.id, title: title, turns: turns)
      }
      .onChange(of: settledLiveTurnCount) { _, _ in
        services.refreshWidgetCredits()
        services.refreshWidgetPendingDecisions()
      }
      .onChange(of: services.navigator.composeRequest, initial: true) { _, _ in takeComposeRequest() }
      .refreshable { await model.refresh() }
      .sensoryFeedback(trigger: model.hapticTrigger) { _, trigger in trigger?.haptic.feedback }
  }

  @ViewBuilder
  private var transcriptMenu: some View {
    if exportTask != nil {
      ProgressView()
        .accessibilityLabel("Loading the whole conversation")
        .accessibilityIdentifier("session-transcript-progress")
    } else {
      Menu("Transcript", systemImage: "ellipsis.circle") {
        Button("Copy transcript", systemImage: "doc.on.doc") { export(.copy) }
          .accessibilityIdentifier("session-transcript-copy-btn")
        Button("Share transcript", systemImage: "square.and.arrow.up") { export(.share) }
          .accessibilityIdentifier("session-transcript-share-btn")
      }
      .disabled(model.transcript.state != .loaded)
      .accessibilityIdentifier("session-transcript-menu-btn")
    }
  }

  private enum ExportAction { case copy, share }

  /// Pages in the rest of the conversation first, so the text is never a partial transcript.
  private func export(_ action: ExportAction) {
    guard exportTask == nil else { return }
    exportTask = Task {
      defer { exportTask = nil }
      let complete = await model.transcript.loadAll()
      guard !Task.isCancelled else { return }
      guard complete else {
        exportFailed = true
        return
      }
      let text = TranscriptExport.text(title: title, turns: model.exportTurns)
      switch action {
      case .copy:
        UIPasteboard.general.string = text
        copiedCount += 1
      case .share:
        transcriptShare = TranscriptShare(title: TranscriptExport.heading(title), text: text)
      }
    }
  }

  private var approvalActions: ApprovalActions? {
    guard model.canAnswerApprovals else { return nil }
    return ApprovalActions(
      state: { [model] action, questID in model.approvalState(for: action, questID: questID) },
      respond: { [model] action, questID, decision in
        Task { await model.respond(to: action, questID: questID, decision: decision) }
      })
  }

  /// Live turns that reached a terminal state; each one spent credits, so the Credits widget re-reads the balance.
  private var settledLiveTurnCount: Int {
    model.liveTurns.filter { $0.status?.isTerminal ?? false }.count
  }

  private func resolveTitleIfNeeded() async {
    guard title.isEmpty,
      let name = await SessionLookup.name(
        forSession: session.id, api: services.api, cache: services.sessionListCache, turns: model.transcript.turns)
    else { return }
    title = name
    // The widget row was recorded without a name when the turns first loaded.
    services.chatTurnsChanged(sessionID: session.id, title: name, turns: model.turns)
  }

  /// An App Intent (Start quest) asked for this session's composer: prefill and focus it.
  private func takeComposeRequest() {
    guard let request = services.navigator.takeComposeRequest(forSession: session.id) else { return }
    if !request.draft.isEmpty { model.draft = request.draft }
    composerFocused = true
  }

  @ViewBuilder
  private var content: some View {
    let transcript = model.transcript
    switch (transcript.state, model.messages.isEmpty) {
    case (.idle, true), (.loading, true):
      TranscriptSkeleton()
        .accessibilityIdentifier("transcript-loading")
    case (.failed(let error), true):
      ContentUnavailableView {
        Label("Couldn't load this conversation", systemImage: "wifi.exclamationmark")
      } description: {
        Text(error.message)
      } actions: {
        if error.isRetryable {
          Button("Try Again") { Task { await model.refresh() } }
            .buttonStyle(.borderedProminent)
        }
      }
    case (.loaded, true):
      ContentUnavailableView(
        "Start the conversation", systemImage: "text.bubble",
        description: Text("Send a message below."))
    default:
      transcriptList
    }
  }

  private var transcriptList: some View {
    ScrollViewReader { proxy in
      ScrollView {
        LazyVStack(spacing: Tokens.Spacing.l) {
          if case .failed(let error) = model.transcript.state {
            InlineErrorBanner(message: error.message) { Task { await model.refresh() } }
          }
          ForEach(model.messages) { message in
            MessageBubble(message: message)
              .id(message.id)
              .task { await model.transcript.loadMoreIfNeeded(currentMessage: message) }
            if message.role == .user, let failure = model.sendFailure(forQuestID: message.questID) {
              SendFailureRow(error: failure) { Task { await model.retry(questID: message.questID) } }
            }
          }
          footer
        }
        .frame(maxWidth: Tokens.Layout.transcriptMaxWidth)
        .padding(.horizontal, Tokens.Spacing.m)
        .padding(.vertical, Tokens.Spacing.s)
        .frame(maxWidth: .infinity)
      }
      .scrollDismissesKeyboard(.interactively)
      .defaultScrollAnchor(.bottom)
      // Links in model output never reach the system directly (see `TranscriptLinkPolicy`).
      .environment(
        \.openURL,
        OpenURLAction { url in
          guard let page = TranscriptLinkPolicy.webPage(for: url) else { return .discarded }
          linkedPage = page
          return .handled
        }
      )
      .onChange(of: model.messages.last) { _, last in
        // From iOS 18 the bottom anchor also holds through size changes. An animated scrollTo racing a
        // reply's height change can leave the lazy stack blank until the next scroll, so it is not animated.
        guard #unavailable(iOS 18.0), let last else { return }
        proxy.scrollTo(last.id, anchor: .bottom)
      }
      .accessibilityIdentifier("transcript-scroll")
    }
  }

  @ViewBuilder
  private var footer: some View {
    let transcript = model.transcript
    if transcript.isLoadingMore {
      ProgressView()
    } else if let error = transcript.loadMoreError {
      InlineErrorBanner(message: error.message) { Task { await transcript.loadMore() } }
    } else if transcript.hasMore {
      Button("Load more") { Task { await transcript.loadMore() } }
        .buttonStyle(.bordered)
    }
  }

  private var composer: some View {
    ChatComposer(
      draft: $model.draft, isFocused: $composerFocused, canSend: model.canSend,
      agentRun: model.canRunAgent ? $model.sendsAsAgentRun : nil,
      onDictate: { isRecordingVoice = true },
      onVoiceConversation: { services.navigator.startVoiceConversation(.session(session.id)) }, onSend: send)
  }

  private func send() {
    guard model.canSend else { return }
    Task { await model.send() }
  }
}

/// Shown under a message the server never accepted.
private struct SendFailureRow: View {
  let error: APIError
  let retry: () -> Void

  var body: some View {
    ViewThatFits(in: .horizontal) {
      HStack(spacing: Tokens.Spacing.s) { content }
      VStack(alignment: .trailing, spacing: Tokens.Spacing.xs) { content }
    }
    .frame(maxWidth: .infinity, alignment: .trailing)
    .accessibilityIdentifier("chat-send-failure")
  }

  @ViewBuilder
  private var content: some View {
    Label("Not sent. \(error.message)", systemImage: "exclamationmark.circle")
      .font(Tokens.Typography.meta)
      .foregroundStyle(Tokens.Palette.destructive)
    if error.isRetryable || error == .malformedResponse {
      Button("Retry", action: retry)
        .font(Tokens.Typography.meta.weight(.semibold))
        .frame(minHeight: 44)
    }
  }
}

/// Mirrors `MessageBubble`: a trailing prompt bubble, then a leading multi-line reply.
private struct TranscriptSkeleton: View {
  private static let replyFractions: [[CGFloat]] = [[0.95, 0.9, 0.6], [0.92, 0.85, 0.9, 0.45]]

  var body: some View {
    SkeletonContainer(label: "Loading conversation") {
      VStack(spacing: Tokens.Spacing.l) {
        ForEach(Self.replyFractions.indices, id: \.self) { turn in
          SkeletonBlock(
            widthFraction: Tokens.Layout.promptWidthFraction * 0.7, height: 40, alignment: .trailing,
            cornerRadius: Tokens.Radius.md)
          VStack(spacing: Tokens.Spacing.s) {
            ForEach(Self.replyFractions[turn].indices, id: \.self) { line in
              SkeletonBlock(widthFraction: Self.replyFractions[turn][line])
            }
          }
        }
      }
      .frame(maxWidth: Tokens.Layout.transcriptMaxWidth)
      .padding(.horizontal, Tokens.Spacing.m)
      .padding(.vertical, Tokens.Spacing.s)
    }
  }
}
