import B4MKit
import SwiftUI

/// Studio's bottom bar: Image / Video / Music, a model menu, a prompt and Generate.
struct StudioCreateBar: View {
  @Bindable var model: StudioCreateViewModel
  /// Set by Studio; offers starting from a photo. Absent where the bar has no upload route.
  var photoContext: StudioEditContext?
  @FocusState private var isFocused: Bool
  @Environment(\.dynamicTypeSize) private var dynamicTypeSize
  @State private var showsParams = false
  @ScaledMetric(relativeTo: .title) private var iconSize: CGFloat = 32

  var body: some View {
    VStack(alignment: .leading, spacing: Tokens.Spacing.s) {
      topRow
      if !model.videoInputs.isEmpty {
        inputsRow
      }
      if !model.controls.isEmpty || model.estimatedCredits != nil {
        paramsRow
      }
      if let note = model.paramsNote {
        Text(note)
          .font(Tokens.Typography.meta)
          .foregroundStyle(Tokens.Palette.secondaryText)
          .accessibilityIdentifier("studio-create-params-note")
      }
      if let error = model.error {
        Text(error.message)
          .font(Tokens.Typography.meta)
          .foregroundStyle(Tokens.Palette.destructive)
          .accessibilityIdentifier("studio-create-error")
      }
      HStack(alignment: .bottom, spacing: Tokens.Spacing.s) {
        if let photoContext { StudioPhotoButton(context: photoContext) }
        promptField
        generateButton
      }
    }
    .padding(.horizontal, Tokens.Spacing.m)
    .padding(.vertical, Tokens.Spacing.s)
    .background(.bar)
    .task(id: model.kind) { await model.loadModels() }
    .sheet(isPresented: $showsParams) { StudioParamsSheet(model: model) }
  }

  /// At accessibility text sizes the model menu moves under the picker; beside the fixed-width picker
  /// its name would wrap one word per line.
  @ViewBuilder
  private var topRow: some View {
    if dynamicTypeSize.isAccessibilitySize {
      VStack(alignment: .leading, spacing: Tokens.Spacing.s) {
        kindPicker
        modelMenu
      }
    } else {
      HStack(spacing: Tokens.Spacing.s) {
        kindPicker
        Spacer(minLength: 0)
        modelMenu
      }
    }
  }

  private var kindPicker: some View {
    Picker("Create", selection: $model.kind) {
      ForEach(GenerationKind.promptable, id: \.self) { kind in Text(kind.title).tag(kind) }
    }
    .pickerStyle(.segmented)
    // Segmented control text does not grow with Dynamic Type, so a scaled width would only squeeze the model menu.
    .frame(maxWidth: 260)
    .accessibilityIdentifier("studio-create-kind")
  }

  /// The images attached by "Turn into...": each can be removed, and the prompt and settings stay editable.
  private var inputsRow: some View {
    VStack(alignment: .leading, spacing: Tokens.Spacing.xs) {
      ScrollView(.horizontal, showsIndicators: false) {
        HStack(spacing: Tokens.Spacing.s) {
          ForEach(model.videoInputs) { input in
            InputChip(input: input) { model.remove(input: input) }
          }
        }
      }
      if let issue = model.inputIssue {
        Text(issue)
          .font(Tokens.Typography.meta)
          .foregroundStyle(Tokens.Palette.secondaryText)
          .accessibilityIdentifier("studio-create-input-issue")
      }
    }
  }

  /// The summary chip opens the full panel; the prompt stays the one field a first-time user needs.
  /// At accessibility sizes the cost moves under the chip, or the two squeeze each other into mid-word breaks.
  private var paramsRow: some View {
    let stacked = dynamicTypeSize.isAccessibilitySize
    let layout =
      stacked
      ? AnyLayout(VStackLayout(alignment: .leading, spacing: Tokens.Spacing.xs))
      : AnyLayout(HStackLayout(spacing: Tokens.Spacing.s))
    return layout {
      if !model.controls.isEmpty {
        Button {
          showsParams = true
        } label: {
          Label(model.paramsSummary ?? "Model defaults", systemImage: "slider.horizontal.3")
            .font(Tokens.Typography.meta)
            .lineLimit(chipWraps ? nil : 1)
            .multilineTextAlignment(.leading)
            .fixedSize(horizontal: false, vertical: true)
            .padding(.horizontal, Tokens.Spacing.s)
            .padding(.vertical, Tokens.Spacing.xs)
            .background(Tokens.Palette.groupedBackground, in: chipShape)
        }
        .buttonStyle(.plain)
        .frame(minHeight: 44)
        .accessibilityLabel("Settings, \(model.spokenParamsSummary ?? "model defaults")")
        .accessibilityIdentifier("studio-create-params")
      }
      if !stacked { Spacer(minLength: 0) }
      if let credits = model.estimatedCredits {
        Text("\(credits) credits")
          .font(Tokens.Typography.meta)
          .foregroundStyle(Tokens.Palette.secondaryText)
          .monospacedDigit()
          .accessibilityLabel("Estimated cost, \(credits) credits")
          .accessibilityIdentifier("studio-create-cost")
      }
    }
  }

  /// The chip wraps only where it also drops the Capsule, whose round ends would cut into a wrapped summary.
  /// Below that it truncates to one line.
  private var chipWraps: Bool { dynamicTypeSize >= .xxxLarge }

  private var chipShape: AnyShape {
    chipWraps
      ? AnyShape(RoundedRectangle(cornerRadius: Tokens.Radius.md, style: .continuous)) : AnyShape(Capsule())
  }

  @ViewBuilder
  private var modelMenu: some View {
    if let selected = model.selectedModel {
      Menu {
        ForEach(model.availableModels) { option in
          Button {
            model.select(model: option)
          } label: {
            if option.id == selected.id { Label(option.name, systemImage: "checkmark") } else { Text(option.name) }
          }
        }
      } label: {
        Label(selected.name, systemImage: "chevron.up.chevron.down")
          .labelStyle(.titleAndIcon)
          .font(Tokens.Typography.meta)
          .multilineTextAlignment(.leading)
          .fixedSize(horizontal: false, vertical: true)
      }
      .frame(minHeight: 44)
      .accessibilityLabel("Model, \(selected.name)")
      .accessibilityIdentifier("studio-create-model")
    } else {
      ProgressView().frame(minWidth: 44, minHeight: 44)
    }
  }

  private var promptField: some View {
    TextField(placeholder, text: $model.prompt, axis: .vertical)
      .lineLimit(1...5)
      .focused($isFocused)
      .padding(.horizontal, Tokens.Spacing.m)
      .padding(.vertical, Tokens.Spacing.s + 2)
      .background(Tokens.Palette.groupedBackground)
      .clipShape(RoundedRectangle(cornerRadius: Tokens.Radius.md, style: .continuous))
      .overlay {
        RoundedRectangle(cornerRadius: Tokens.Radius.md, style: .continuous)
          .strokeBorder(Tokens.Palette.divider, lineWidth: 1)
      }
      .accessibilityIdentifier("studio-create-prompt")
  }

  private var placeholder: String {
    switch model.kind {
    case .image: "Describe an image"
    case .video: "Describe a video"
    case .music: "Describe a song"
    case .scene: ""
    }
  }

  private var generateButton: some View {
    Button {
      Task {
        if await model.submit() { isFocused = false }
      }
    } label: {
      Group {
        if model.isSubmitting {
          ProgressView()
        } else {
          Image(systemName: "sparkles")
            .font(.system(size: iconSize * 0.6, weight: .semibold))
        }
      }
      .frame(width: iconSize, height: iconSize)
      .background(model.canSubmit ? Tokens.Palette.brand : Tokens.Palette.divider, in: Circle())
      .foregroundStyle(.white)
    }
    .disabled(!model.canSubmit)
    .frame(minWidth: 44, minHeight: 44)
    .accessibilityLabel("Generate \(model.kind.title.lowercased())")
    .accessibilityIdentifier("studio-create-generate")
  }
}

extension StudioSubmitError {
  var message: String {
    switch self {
    case .refused(let failure): failure.message
    case .rejected(_, let message): message
    case .api(let error): error.message
    }
  }
}

private struct InputChip: View {
  let input: StudioInput
  let onRemove: () -> Void
  @ScaledMetric(relativeTo: .body) private var thumbSize: CGFloat = 32

  var body: some View {
    HStack(spacing: Tokens.Spacing.xs) {
      CachedThumbnail(url: input.item.url)
        .frame(width: min(thumbSize, 64), height: min(thumbSize, 64))
        .clipShape(RoundedRectangle(cornerRadius: Tokens.Radius.sm, style: .continuous))
      Text(input.role.title)
        .font(Tokens.Typography.meta)
      Button(action: onRemove) {
        Image(systemName: "xmark.circle.fill")
          .foregroundStyle(Tokens.Palette.secondaryText)
          .frame(minWidth: 44, minHeight: 44)
      }
      .accessibilityLabel("Remove \(input.role.title) image")
      .accessibilityIdentifier("studio-create-input-remove-\(input.role.rawValue)")
    }
    .padding(.leading, Tokens.Spacing.xs)
    .background(Tokens.Palette.groupedBackground, in: Capsule())
    .accessibilityElement(children: .combine)
    .accessibilityIdentifier("studio-create-input-\(input.role.rawValue)")
  }
}
