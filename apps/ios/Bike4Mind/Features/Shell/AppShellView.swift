import B4MKit
import SwiftUI

/// Signed-in navigation skeleton: one stack rooted at the start-of-chat home. At regular width the notebook
/// list sits beside it as a split-view sidebar; at compact width it is a leading drawer instead. The stack's
/// path and the drawer's open state live in `AppNavigator`, which deep links and notification taps drive, so
/// a size-class change swaps the chrome without losing the screen.
struct AppShellView: View {
  @Environment(AppServices.self) private var services
  @Environment(\.horizontalSizeClass) private var sizeClass
  @State private var columns: NavigationSplitViewVisibility = .all
  /// Owned here rather than by the home view: a size-class change rebuilds the stack, and the draft must
  /// survive it.
  @State private var homeModel: NewConversationViewModel

  init(api: any B4MAPI, activities: any QuestActivityTracking) {
    _homeModel = State(initialValue: NewConversationViewModel(api: api, activities: activities))
  }

  var body: some View {
    let navigator = services.navigator
    // A stable container, so the covers below stay presented when the layout branch swaps.
    ZStack {
      if sizeClass == .regular {
        NavigationSplitView(columnVisibility: $columns) {
          NotebookSidebarList(recents: services.sessionsModel, selection: navigator.sidebarSelection)
            .background(Tokens.Palette.sidebar.ignoresSafeArea())
        } detail: {
          ShellStack(homeModel: homeModel)
        }
        .navigationSplitViewStyle(.balanced)
      } else {
        ZStack(alignment: .leading) {
          ShellStack(homeModel: homeModel)
          HomeDrawer()
        }
      }
    }
    .onChange(of: sizeClass, initial: true) { _, newValue in
      navigator.setSidebarLayout(newValue == .regular)
    }
    .fullScreenCover(
      item: Binding(
        get: { navigator.voiceRequest },
        set: { if $0 == nil { navigator.endVoiceConversation(startedSessionID: nil) } })
    ) { request in
      VoiceConversationView(request: request)
    }
    .inAppSafari(
      url: Binding(
        get: { navigator.externalURL },
        set: { if $0 == nil { navigator.consumeExternalURL() } }))
  }
}

/// The one navigation stack both layouts show: the split view's detail column, or the full screen under
/// the drawer.
private struct ShellStack: View {
  @Environment(AppServices.self) private var services
  let homeModel: NewConversationViewModel

  var body: some View {
    @Bindable var navigator = services.navigator
    NavigationStack(path: $navigator.sessionPath) {
      NewConversationView(model: homeModel)
        .navigationDestination(for: SessionsDestination.self) { destination in
          switch destination {
          case .sessionList:
            SessionsView()
          case .session(let session):
            SessionDetailView(session: session)
              // Opening a conversation is the first moment the app has shown the user value, so this is
              // when the one-time system notification prompt appears.
              .task { await services.push.userDidReachValueMoment() }
          case .settings:
            SettingsView()
          case .studio:
            MediaGalleryView()
          case .artifacts:
            ArtifactsView()
          case .brief(let id):
            BriefView(briefID: id)
          }
        }
    }
  }
}
