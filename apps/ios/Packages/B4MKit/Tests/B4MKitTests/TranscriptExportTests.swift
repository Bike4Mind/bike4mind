import XCTest

@testable import B4MKit

final class TranscriptExportTests: XCTestCase {
  private func turn(
    _ id: String, prompt: String? = "p", reply: String? = "r", status: QuestTurn.Status? = .done,
    kind: QuestTurn.Kind? = nil, pendingAction: PendingAction? = nil
  ) -> QuestTurn {
    QuestTurn(
      id: id, prompt: prompt, reply: reply, status: status, kind: kind, createdAt: Samples.date,
      pendingAction: pendingAction)
  }

  func testHeadingThenLabelledSectionsInOrder() {
    let text = TranscriptExport.text(
      title: "Trip plan",
      turns: [turn("a", prompt: "Hi", reply: "Hello!"), turn("b", prompt: "Where?", reply: "Lisbon.")])

    XCTAssertEqual(
      text, "# Trip plan\n\nYou:\n\nHi\n\nAssistant:\n\nHello!\n\nYou:\n\nWhere?\n\nAssistant:\n\nLisbon.")
  }

  func testFencedCodeBlockIsKeptByteForByte() {
    let reply = "Try this:\n\n```swift\nlet x = 1\n  print(x)\n```\n\nDone."
    let text = TranscriptExport.text(title: "t", turns: [turn("a", reply: reply)])

    XCTAssertTrue(text.hasSuffix("Assistant:\n\n" + reply))
  }

  func testUnclosedFenceIsClosedSoLaterSectionsStayOutOfIt() {
    let text = TranscriptExport.text(
      title: "t",
      turns: [turn("a", reply: "Here:\n~~~~python\nprint(1)\n```"), turn("b", prompt: "Next", reply: "ok")])

    XCTAssertTrue(text.contains("Here:\n~~~~python\nprint(1)\n```\n~~~~\n\nYou:\n\nNext"))
  }

  func testClosedFenceAndIndentedNonFenceAreLeftAlone() {
    XCTAssertEqual(TranscriptExport.closingOpenFence("```\na\n```"), "```\na\n```")
    XCTAssertEqual(TranscriptExport.closingOpenFence("    ```\ncode"), "    ```\ncode")
    XCTAssertEqual(TranscriptExport.closingOpenFence("````\n```\n"), "````\n```\n\n````")
  }

  func testUnclosedFenceInCRLFTextIsClosed() {
    let cut = "Intro\r\n```swift\r\nlet a = 1"
    XCTAssertEqual(TranscriptExport.closingOpenFence(cut), cut + "\n```")
    XCTAssertEqual(TranscriptExport.closingOpenFence("~~~\r\na\r\n~~~"), "~~~\r\na\r\n~~~")
  }

  func testOnlyCommonMarkLineEndingsStartAFenceLine() {
    for separator in ["\u{2028}", "\u{2029}", "\u{85}", "\u{0B}", "\u{0C}"] {
      let text = "See" + separator + "```swift"
      XCTAssertEqual(TranscriptExport.closingOpenFence(text), text)
    }
    XCTAssertEqual(TranscriptExport.closingOpenFence("See\r```"), "See\r```\n```")
  }

  func testBacktickRunWithABacktickInItsInfoStringIsNotAFence() {
    XCTAssertEqual(TranscriptExport.closingOpenFence("```x``` is inline"), "```x``` is inline")
    XCTAssertEqual(TranscriptExport.closingOpenFence("~~~x~~~\ncode"), "~~~x~~~\ncode\n~~~")
  }

  func testEmptyAndWhitespaceSidesAreSkipped() {
    let text = TranscriptExport.text(
      title: "t",
      turns: [turn("a", prompt: nil, reply: "only reply"), turn("b", prompt: "only prompt", reply: " \n ")])

    XCTAssertEqual(text, "# t\n\nAssistant:\n\nonly reply\n\nYou:\n\nonly prompt")
  }

  func testErrorSystemAndOutOfBandRepliesAreSkippedButTheirPromptsKept() {
    let text = TranscriptExport.text(
      title: "t",
      turns: [
        turn("a", prompt: "one", reply: "Out of credits", kind: .error),
        turn("b", prompt: "two", reply: "system note", kind: .system),
        turn("c", prompt: "three", reply: "oob note", kind: .oob),
      ])

    XCTAssertEqual(text, "# t\n\nYou:\n\none\n\nYou:\n\ntwo\n\nYou:\n\nthree")
  }

  func testInFlightAndAwaitingApprovalTurnsAreSkippedWhole() {
    let action = PendingAction(tool: "file_delete", parameters: [:], requestedAt: Samples.date)
    let text = TranscriptExport.text(
      title: "t",
      turns: [
        turn("a", prompt: "kept", reply: "yes"),
        turn("b", prompt: "running", reply: "partial", status: .running),
        turn("c", prompt: "queued", reply: nil, status: .pending),
        turn("d", prompt: "approve?", reply: "", status: .done, pendingAction: action),
      ])

    XCTAssertEqual(text, "# t\n\nYou:\n\nkept\n\nAssistant:\n\nyes")
  }

  func testStoppedVoiceTranscriptAndStatuslessRepliesAreKept() {
    let text = TranscriptExport.text(
      title: "t",
      turns: [
        turn("a", prompt: nil, reply: "half an answer", status: .stopped),
        turn("b", prompt: nil, reply: "spoken", kind: .voiceTranscript),
        turn("c", prompt: nil, reply: "legacy", status: nil),
      ])

    XCTAssertEqual(
      text, "# t\n\nAssistant:\n\nhalf an answer\n\nAssistant:\n\nspoken\n\nAssistant:\n\nlegacy")
  }

  func testOnlyTrailingWhitespaceIsTrimmed() {
    let text = TranscriptExport.text(title: "t", turns: [turn("a", prompt: nil, reply: "    indented\n\n  ")])

    XCTAssertEqual(text, "# t\n\nAssistant:\n\n    indented")
  }

  func testTitleIsCollapsedToOneLineAndBlankBecomesUntitled() {
    XCTAssertEqual(TranscriptExport.text(title: "  Line one\n  line two \n", turns: []), "# Line one line two")
    XCTAssertEqual(TranscriptExport.text(title: " \n ", turns: []), "# Untitled")
  }

  func testRealisticNotebookExport() {
    let turns = [
      turn(
        "1", prompt: "How do I debounce a search field in SwiftUI?",
        reply: """
          Use a task keyed on the query:

          ```swift
          .task(id: query) {
            try? await Task.sleep(for: .milliseconds(300))
            await search(query)
          }
          ```

          The task restarts on every keystroke.
          """),
      turn("2", prompt: "Run it against staging", reply: "Out of credits", kind: .error),
      turn("3", prompt: "Thanks", reply: "Anytime.\n"),
    ]

    let text = TranscriptExport.text(title: "SwiftUI search", turns: turns)

    XCTAssertEqual(
      text,
      """
      # SwiftUI search

      You:

      How do I debounce a search field in SwiftUI?

      Assistant:

      Use a task keyed on the query:

      ```swift
      .task(id: query) {
        try? await Task.sleep(for: .milliseconds(300))
        await search(query)
      }
      ```

      The task restarts on every keystroke.

      You:

      Run it against staging

      You:

      Thanks

      Assistant:

      Anytime.
      """)
  }
}

final class TranscriptMessageSettledTests: XCTestCase {
  private func message(
    role: TranscriptMessage.Role, status: QuestTurn.Status?, pendingAction: PendingAction? = nil
  ) -> TranscriptMessage {
    TranscriptMessage(
      id: "m", questID: "q", role: role, text: "x", createdAt: Samples.date, status: status,
      pendingAction: pendingAction)
  }

  func testSettledStates() {
    let action = PendingAction(tool: "t", parameters: [:], requestedAt: Samples.date)
    XCTAssertTrue(message(role: .user, status: .running).isSettled)
    XCTAssertTrue(message(role: .assistant, status: .done).isSettled)
    XCTAssertTrue(message(role: .assistant, status: .stopped).isSettled)
    XCTAssertTrue(message(role: .assistant, status: nil).isSettled)
    XCTAssertFalse(message(role: .assistant, status: .running).isSettled)
    XCTAssertFalse(message(role: .assistant, status: .pending).isSettled)
    XCTAssertFalse(message(role: .assistant, status: .done, pendingAction: action).isSettled)
  }
}
