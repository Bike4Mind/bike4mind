import B4MKit
import SwiftUI

/// The notebook navigation list: action rows, recent notebooks and the account row. Shown inside the
/// drawer (`HomeDrawer`, no selection) and as the iPad regular-width sidebar, which highlights
/// `selection`. Every row routes through `AppNavigator`, so both layouts land on the same stack.
struct NotebookSidebarList: View {
  @Environment(AppServices.self) private var services
  let recents: SessionsViewModel
  var selection: SidebarItem? = nil
  private var profile: AccountProfile? { services.cachedAccountProfile }

  var body: some View {
    VStack(spacing: 0) {
      ScrollView {
        VStack(alignment: .leading, spacing: Tokens.Spacing.xs) {
          row("New chat", symbol: "square.and.pencil", id: "drawer-newchat-btn", item: .newChat) {
            services.navigator.apply(.compose(ComposeRequest(target: .newConversation)))
          }
          row("Voice chat", symbol: "waveform", id: "drawer-voice-btn") {
            services.navigator.startVoiceConversation(.newConversation)
          }
          row("Studio", symbol: "wand.and.stars", id: "drawer-studio-btn", item: .studio) {
            services.navigator.apply(.media)
          }
          row("Brief", symbol: "text.badge.checkmark", id: "drawer-brief-btn", item: .brief) {
            services.navigator.openLatestBrief()
          }
          if services.artifactsFeatureEnabled {
            row("Artifacts", symbol: "shippingbox", id: "drawer-artifacts-btn", item: .artifacts) {
              services.navigator.openArtifacts()
            }
          }
          row("Lakes", symbol: "drop", id: "drawer-lakes-btn", item: .lakes) {
            services.navigator.openLakes()
          }
          notebooks
        }
        .padding(.horizontal, Tokens.Spacing.s + Tokens.Spacing.xs / 2)
        .padding(.top, Tokens.Spacing.m)
      }
      Rectangle().fill(Tokens.Palette.divider).frame(height: 1)
      accountRow
    }
    // Keyed on the selection so the sidebar, mounted once, picks up a chat started from home; the drawer
    // passes no selection and reloads on each open instead.
    .task(id: selection) { await recents.load() }
    .task { await services.refreshAccountProfile() }
    .task { await services.refreshArtifactsFeature() }
  }

  private var notebooks: some View {
    VStack(alignment: .leading, spacing: Tokens.Spacing.xs) {
      Text("Notebooks")
        .font(Tokens.Typography.caption.weight(.semibold))
        .foregroundStyle(Tokens.Palette.secondaryText)
        .padding(.horizontal, Tokens.Spacing.s + Tokens.Spacing.xs)
        .padding(.top, Tokens.Spacing.m)
        .accessibilityAddTraits(.isHeader)
      ForEach(recents.drawerRecents) { session in
        let isSelected = selection == .notebook(id: session.id)
        Button {
          services.navigator.openSession(session)
        } label: {
          Text(session.title)
            .lineLimit(1)
        }
        .buttonStyle(SidebarRowStyle(isSelected: isSelected))
        .accessibilityAddTraits(isSelected ? .isSelected : [])
        .accessibilityIdentifier("drawer-notebook-row")
      }
      row("All notebooks", symbol: "clock.arrow.circlepath", id: "drawer-all-notebooks-btn", item: .allNotebooks) {
        services.navigator.apply(.sessions)
      }
    }
  }

  /// `item` is the sidebar entry the row highlights for; a row without one (Voice chat) never shows selected.
  private func row(
    _ title: String, symbol: String, id: String, item: SidebarItem? = nil, action: @escaping () -> Void
  ) -> some View {
    let isSelected = item != nil && item == selection
    return Button(action: action) {
      Label(title, systemImage: symbol)
    }
    .buttonStyle(SidebarRowStyle(isSelected: isSelected))
    .accessibilityAddTraits(isSelected ? .isSelected : [])
    .accessibilityIdentifier(id)
  }

  private var accountRow: some View {
    let isSelected = selection == .account
    return Button {
      services.navigator.apply(.settings)
    } label: {
      HStack(spacing: Tokens.Spacing.s) {
        AccountAvatar(initial: profile?.initial, diameter: 36)
        VStack(alignment: .leading, spacing: 0) {
          Text(profile?.displayName ?? "Your account")
            .font(Tokens.Typography.row.weight(.semibold))
            .foregroundStyle(Tokens.Palette.primaryText)
            .lineLimit(1)
          if let email = profile?.email {
            Text(email)
              .font(Tokens.Typography.caption)
              .foregroundStyle(Tokens.Palette.secondaryText)
              .lineLimit(1)
          }
        }
        Spacer(minLength: 0)
      }
      .frame(minHeight: 44)
      .padding(.horizontal, Tokens.Spacing.m)
      .padding(.vertical, Tokens.Spacing.s)
      .background(isSelected ? Tokens.Palette.sidebarSelected : .clear)
      .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .accessibilityElement(children: .combine)
    .accessibilityAddTraits(isSelected ? .isSelected : [])
    .accessibilityIdentifier("drawer-account-btn")
  }
}

/// A sidebar row styled like the web sidenav row (SidenavItem, Notebook/Sidenav/kit): body-sm ink,
/// 12pt side padding, radius md, the web's focused background while pressed or selected. The row keeps
/// the 44pt iOS touch target where the web uses 36px.
private struct SidebarRowStyle: ButtonStyle {
  var isSelected = false

  func makeBody(configuration: Configuration) -> some View {
    configuration.label
      .font(Tokens.Typography.row)
      .foregroundStyle(Tokens.Palette.sidebarText)
      .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
      .padding(.horizontal, Tokens.Spacing.s + Tokens.Spacing.xs)
      .background(
        configuration.isPressed || isSelected ? Tokens.Palette.sidebarSelected : .clear,
        in: RoundedRectangle(cornerRadius: Tokens.Radius.md, style: .continuous)
      )
      .contentShape(Rectangle())
  }
}
