import Foundation

/// Plain text for Copy/Share transcript: a `# <title>` heading, then `You:` / `Assistant:` sections with
/// the markdown kept as written. Turns still in flight or awaiting approval are left out whole, as are
/// error, system and out-of-band replies (the prompt that led to them stays).
public enum TranscriptExport {
  public static func text(title: String, turns: [QuestTurn]) -> String {
    var sections = ["# " + heading(title)]
    for turn in turns where isSettled(turn) {
      if let prompt = body(turn.prompt) {
        sections.append("You:\n\n" + prompt)
      }
      if exportsReply(of: turn.kind), let reply = body(turn.reply) {
        sections.append("Assistant:\n\n" + reply)
      }
    }
    return sections.joined(separator: "\n\n")
  }

  /// The title as one line, or "Untitled"; also the share sheet's subject.
  public static func heading(_ title: String) -> String {
    let collapsed = title.components(separatedBy: .newlines)
      .map { $0.trimmingCharacters(in: .whitespaces) }
      .filter { !$0.isEmpty }
      .joined(separator: " ")
    return collapsed.isEmpty ? "Untitled" : collapsed
  }

  /// Same in-flight rule as `TranscriptMapper.messages(for:)`.
  private static func isSettled(_ turn: QuestTurn) -> Bool {
    let inFlight = turn.status.map { !$0.isTerminal } ?? false
    return !inFlight && turn.pendingAction == nil
  }

  private static func exportsReply(of kind: QuestTurn.Kind?) -> Bool {
    switch kind {
    case nil, .message, .voiceTranscript: return true
    case .error, .system, .oob: return false
    }
  }

  private static func body(_ text: String?) -> String? {
    guard let text, !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return nil }
    var trimmed = Substring(text)
    while let last = trimmed.last, last.isWhitespace { trimmed.removeLast() }
    return closingOpenFence(String(trimmed))
  }

  /// A reply cut off inside a code fence would swallow every later section into that code block, so the
  /// fence is closed with the same marker it opened with.
  static func closingOpenFence(_ text: String) -> String {
    var open: (marker: Character, length: Int)?
    // CommonMark line endings only: a CRLF pair is one Character, and `isNewline` would also split on
    // U+2028/NEL/VT/FF, which renderers keep inside a line, so a "```" after one is no fence.
    let lines = text.split(omittingEmptySubsequences: false) { $0 == "\n" || $0 == "\r\n" || $0 == "\r" }
    for line in lines {
      guard let fence = fence(in: line) else { continue }
      if let current = open {
        let isCloser =
          fence.marker == current.marker && fence.length >= current.length
          && fence.rest.allSatisfy(\.isWhitespace)
        if isCloser { open = nil }
      } else {
        open = (fence.marker, fence.length)
      }
    }
    guard let open else { return text }
    return text + "\n" + String(repeating: open.marker, count: open.length)
  }

  /// A CommonMark fence line: up to three spaces of indent, then a run of 3+ backticks or tildes.
  private static func fence(in line: Substring) -> (marker: Character, length: Int, rest: Substring)? {
    let indent = line.prefix(while: { $0 == " " }).count
    guard indent <= 3 else { return nil }
    let afterIndent = line.dropFirst(indent)
    guard let marker = afterIndent.first, marker == "`" || marker == "~" else { return nil }
    let length = afterIndent.prefix(while: { $0 == marker }).count
    guard length >= 3 else { return nil }
    let rest = afterIndent.dropFirst(length)
    // CommonMark: a backtick fence's info string cannot hold a backtick, so "```x```" is inline code.
    if marker == "`", rest.contains("`") { return nil }
    return (marker, length, rest)
  }
}
