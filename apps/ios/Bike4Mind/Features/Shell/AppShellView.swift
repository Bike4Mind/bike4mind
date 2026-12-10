import B4MKit
import SwiftUI

/// Signed-in navigation skeleton: one stack rooted at the start-of-chat home. On iPad at regular width the
/// notebook list sits beside it as a persistent sidebar; everywhere else (every iPhone, in any orientation,
/// and compact-width iPad multitasking) it is a leading drawer instead. The stack keeps one structural
/// identity in both layouts, so a size-class change swaps only the chrome around it and every screen,
/// draft, sheet and push in the stack survives it.
struct AppShellView: View {
  @Environment(AppServices.self) private var services
  @Environment(\.horizontalSizeClass) private var sizeClass

  /// iPhone keeps the drawer even where a Plus/Max reports regular width in landscape.
  private var usesSidebar: Bool {
    sizeClass == .regular && UIDevice.current.userInterfaceIdiom != .phone
  }

  var body: some View {
    let navigator = services.navigator
    HStack(spacing: 0) {
      if usesSidebar {
        NotebookSidebarList(recents: services.sessionsModel, selection: navigator.sidebarSelection)
          .frame(width: Tokens.Layout.sidebarWidth)
          .frame(maxHeight: .infinity)
          .background(Tokens.Palette.sidebar.ignoresSafeArea())
          // The keyboard belongs to the stack beside it; without this the account row rides up with it.
          .ignoresSafeArea(.keyboard, edges: .bottom)
        Rectangle().fill(Tokens.Palette.divider).frame(width: 1).ignoresSafeArea()
      }
      // Only the drawer is conditional in here, so `ShellStack` is never rebuilt by a layout change.
      ZStack(alignment: .leading) {
        ShellStack()
        if !usesSidebar {
          HomeDrawer()
        }
      }
    }
    .onChange(of: usesSidebar, initial: true) { _, newValue in
      navigator.setSidebarLayout(newValue)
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

/// The one navigation stack both layouts show: beside the sidebar, or full screen under the drawer.
private struct ShellStack: View {
  @Environment(AppServices.self) private var services

  var body: some View {
    @Bindable var navigator = services.navigator
    NavigationStack(path: $navigator.sessionPath) {
      NewConversationView(api: services.api, activities: services.questActivities)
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
          case .lakes:
            LakesView()
          case .lake(let id):
            LakeDetailView(lakeID: id)
          case .brief(let id):
            BriefView(briefID: id)
          }
        }
    }
  }
}
