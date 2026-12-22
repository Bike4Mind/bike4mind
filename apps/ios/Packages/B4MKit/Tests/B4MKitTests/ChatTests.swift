import XCTest

@testable import B4MKit

final class ChatFrameTests: XCTestCase {
  private func streamed(_ quest: JSONObject, statusMessage: String = "") -> ActionFrame {
    ActionFrame(
      action: "streamed_chat_completion",
      payload: ["action": "streamed_chat_completion", "quest": .object(quest), "statusMessage": .string(statusMessage)])
  }

  func testParsesTheOptimizedStatusManagerPayload() throws {
    let frame = try XCTUnwrap(
      ChatQuestFrame(
        streamed(
          [
            "id": "q1", "sessionId": "s1", "reply": "Hello", "replies": [], "creditsUsed": 3, "type": "message",
            "status": "running", "prompt": "Hi", "updatedAt": "2026-11-02T00:00:00Z", "images": [],
          ], statusMessage: "Thinking")))
    XCTAssertEqual(frame.questID, "q1")
    XCTAssertEqual(frame.sessionID, "s1")
    XCTAssertEqual(frame.reply, "Hello")
    XCTAssertEqual(frame.status, .running)
    XCTAssertEqual(frame.kind, .message)
    XCTAssertEqual(frame.creditsUsed, 3)
    XCTAssertEqual(frame.prompt, "Hi")
    XCTAssertEqual(frame.statusMessage, "Thinking")
    XCTAssertNil(frame.pendingAction)
  }

  func testParsesPendingActionAndErrorCode() throws {
    let frame = try XCTUnwrap(
      ChatQuestFrame(
        streamed([
          "id": "q1", "sessionId": "s1", "reply": nil, "status": "running", "type": "error",
          "errorCode": "insufficient_credits",
          "pendingAction": [
            "tool": "web_browse", "params": ["url": "https://x.test", "depth": 2], "ts": 1_800_000_000_000,
          ],
        ])))
    XCTAssertEqual(frame.kind, .error)
    XCTAssertEqual(frame.errorCode, .insufficientCredits)
    XCTAssertEqual(frame.pendingAction?.tool, "web_browse")
    XCTAssertEqual(frame.pendingAction?.parameters, ["url": "https://x.test", "depth": "2"])
    XCTAssertEqual(frame.pendingAction?.requestedAt, Date(timeIntervalSince1970: 1_800_000_000))
  }

  /// The final frame as staging sends it: `reply` is null and the text lives only in `replies`.
  func testReplyFallsBackToTheRepliesSlots() throws {
    let final = try XCTUnwrap(
      ChatQuestFrame(
        streamed([
          "id": "q1", "sessionId": "s1", "reply": .null, "replies": ["", "Red\nBlue"], "creditsUsed": 2,
          "type": "message", "status": "done",
        ])))
    XCTAssertEqual(final.reply, "Red\nBlue")
    XCTAssertEqual(final.status, .done)

    let running = try XCTUnwrap(
      ChatQuestFrame(streamed(["id": "q1", "sessionId": "s1", "reply": .null, "replies": [], "status": "running"])))
    XCTAssertNil(running.reply, "a frame with no text keeps whatever an earlier frame showed")

    let legacy = try XCTUnwrap(
      ChatQuestFrame(streamed(["id": "q1", "sessionId": "s1", "reply": "Hello", "replies": [], "status": "running"])))
    XCTAssertEqual(legacy.reply, "Hello")
  }

  func testOtherActionsAndIncompleteFramesAreNotChat() {
    XCTAssertNil(ChatQuestFrame(ActionFrame(action: "streamed_rapid_reply", payload: ["questId": "q1"])))
    XCTAssertNil(ChatQuestFrame(streamed(["id": "q1", "reply": "no session"])))
    XCTAssertNil(ChatQuestFrame(ActionFrame(action: "streamed_chat_completion", payload: ["quest": "nope"])))
  }

  func testStreamFiltersBySession() {
    let mine = RealtimeEvent.frame(streamed(["id": "q1", "sessionId": "s1", "reply": "a"]))
    let theirs = RealtimeEvent.frame(streamed(["id": "q2", "sessionId": "s2", "reply": "b"]))
    XCTAssertEqual(ChatStream.frame(in: mine, sessionID: "s1")?.questID, "q1")
    XCTAssertNil(ChatStream.frame(in: theirs, sessionID: "s1"))
    XCTAssertEqual(ChatStream.frame(in: theirs, sessionID: nil)?.questID, "q2")
    XCTAssertNil(ChatStream.frame(in: .refetchNeeded, sessionID: nil))
  }

  func testUpdatesStreamSkipsOtherActionsAndSessions() async {
    let realtime = FakeRealtime()
    let updates = await ChatStream.updates(from: realtime, sessionID: "s1")
    await realtime.emit(.frame(ActionFrame(action: "agent_text_delta", payload: [:])))
    await realtime.emit(.frame(streamed(["id": "q2", "sessionId": "s2", "reply": "other"])))
    await realtime.emit(.frame(streamed(["id": "q1", "sessionId": "s1", "reply": "mine"])))

    var iterator = updates.makeAsyncIterator()
    let first = await iterator.next()
    XCTAssertEqual(first?.questID, "q1")
    XCTAssertEqual(first?.reply, "mine")
  }

  func testCumulativeReplyReplacesNeverAppends() {
    var turn = QuestTurn(id: "q1", prompt: "Hi", reply: nil, status: .pending, createdAt: Samples.date)
    for (reply, expected) in [
      ("Hel", "Hel"), ("Hello wor", "Hello wor"), ("Hello", "Hello wor"), ("Hello world!", "Hello world!"),
    ] {
      turn = turn.applying(ChatQuestFrame(questID: "q1", sessionID: "s1", reply: reply, status: .running))
      XCTAssertEqual(turn.reply, expected, "a growing reply replaces; a shorter running one is ignored")
    }
    XCTAssertEqual(turn.prompt, "Hi")
  }

  func testOptimizedFramesKeepFieldsTheyOmit() {
    let turn = QuestTurn(
      id: "q1", prompt: "Hi", reply: "x", status: .running, kind: .error, errorCode: .spendCapExceeded,
      createdAt: Samples.date, creditsUsed: 4)
    let next = turn.applying(ChatQuestFrame(questID: "q1", sessionID: "s1", reply: nil, status: nil, kind: nil))
    XCTAssertEqual(next.reply, "x")
    XCTAssertEqual(next.status, .running)
    XCTAssertEqual(next.errorCode, .spendCapExceeded)
    XCTAssertEqual(next.creditsUsed, 4)
  }
}

final class ApprovalStateTests: XCTestCase {
  private let action = PendingAction(tool: "web_browse", parameters: [:], requestedAt: Samples.date)

  func testMapping() {
    XCTAssertEqual(ApprovalState(pendingAction: nil, status: .running, at: Samples.date), .none)
    XCTAssertEqual(ApprovalState(pendingAction: action, status: .running, at: Samples.date), .awaiting(action))
    XCTAssertEqual(ApprovalState(pendingAction: action, status: .pending, at: Samples.date), .awaiting(action))
    XCTAssertEqual(
      ApprovalState(pendingAction: action, status: .running, at: Samples.date.addingTimeInterval(15 * 60 + 1)),
      .lapsed(action))
    XCTAssertEqual(
      ApprovalState(pendingAction: action, status: .done, at: Samples.date), .none, "settled turns ask nothing")
  }

  func testPendingActionFrameDrivesTheBadgeAndClearsWhenResolved() {
    var turn = QuestTurn(id: "q1", prompt: "p", reply: "", status: .running, createdAt: Samples.date)
    turn = turn.applying(
      ChatQuestFrame(questID: "q1", sessionID: "s1", reply: "", status: .running, pendingAction: action))
    XCTAssertEqual(TranscriptMapper.messages(for: turn).last?.badge, .awaitingApproval)

    turn = turn.applying(ChatQuestFrame(questID: "q1", sessionID: "s1", reply: "Done", status: .running))
    XCTAssertNil(turn.pendingAction)
    XCTAssertEqual(TranscriptMapper.messages(for: turn).last?.badge, .working)
  }
}

final class ChatHapticTests: XCTestCase {
  private func turn(
    _ status: QuestTurn.Status?, kind: QuestTurn.Kind = .message, pending: PendingAction? = nil
  ) -> QuestTurn {
    QuestTurn(
      id: "q", prompt: "p", reply: "", status: status, kind: kind, createdAt: Samples.date, pendingAction: pending)
  }

  func testTransitions() {
    let action = PendingAction(tool: "t", parameters: [:], requestedAt: Samples.date)
    XCTAssertEqual(ChatHaptic.transition(from: turn(.pending), to: turn(.running)), .started)
    XCTAssertNil(ChatHaptic.transition(from: turn(.running), to: turn(.running)), "streaming text is not a tick")
    XCTAssertEqual(ChatHaptic.transition(from: turn(.running), to: turn(.running, pending: action)), .needsAttention)
    XCTAssertNil(ChatHaptic.transition(from: turn(.running, pending: action), to: turn(.running, pending: action)))
    XCTAssertEqual(ChatHaptic.transition(from: turn(.running), to: turn(.done)), .finished)
    XCTAssertEqual(ChatHaptic.transition(from: turn(.running), to: turn(.stopped)), .failed)
    XCTAssertEqual(ChatHaptic.transition(from: turn(.running), to: turn(.done, kind: .error)), .failed)
    XCTAssertNil(ChatHaptic.transition(from: turn(.done), to: turn(.done)))
  }
}

final class APIClientQuestTests: XCTestCase {
  func testAPIClientPollsAQuest() async throws {
    let transport = FakeTransport { _ in
      (
        200,
        Data(
          #"{"id":"q1","status":"done","type":"message","sessionId":"s1","reply":"Hi there","replies":[],"images":[],"videos":[],"files":[],"toolPayloads":[]}"#
            .utf8)
      )
    }
    let client = APIClient(
      baseURL: URL(string: "https://api.example.test")!, tokens: FakeTokens([.success("jwt")]), transport: transport)

    let quest = try await client.quest(id: "q1")

    XCTAssertEqual(quest.reply, "Hi there")
    XCTAssertEqual(quest.status, .done)
    let requests = await transport.requests
    XCTAssertEqual(requests.first?.url?.path(), "/api/v1/quests/q1")
  }
}

final class RealtimeHandshakeTests: XCTestCase {
  func testReadsTheWebsocketURLAndMintsTickets() async throws {
    let transport = FakeTransport { request in
      switch request.url?.path() {
      case "/api/settings/serverConfig":
        (200, Data(#"{"websocketUrl":"wss://ws.example.test/prod","cdnUrl":"x"}"#.utf8))
      case "/api/websocket/ticket":
        (201, Data(#"{"ticket":"abc123"}"#.utf8))
      default:
        (404, Data())
      }
    }
    let handshake = RealtimeHandshake(
      baseURL: URL(string: "https://api.example.test")!, tokens: FakeTokens([.success("jwt"), .success("jwt")]),
      transport: transport)

    let url = try await handshake.websocketURL()
    let ticket = try await handshake.mintTicket()

    XCTAssertEqual(url.absoluteString, "wss://ws.example.test/prod")
    XCTAssertEqual(url.appendingTicket(ticket).absoluteString, "wss://ws.example.test/prod?ticket=abc123")
    let ticketRequests = await transport.requests(to: "/api/websocket/ticket")
    let ticketRequest = try XCTUnwrap(ticketRequests.first)
    XCTAssertEqual(ticketRequest.httpMethod, "POST")
    XCTAssertEqual(ticketRequest.value(forHTTPHeaderField: "Authorization"), "Bearer jwt")
  }

  func testMissingWebsocketURLIsMalformed() async {
    let transport = FakeTransport { _ in (200, Data(#"{"cdnUrl":"x"}"#.utf8)) }
    let handshake = RealtimeHandshake(
      baseURL: URL(string: "https://api.example.test")!, tokens: FakeTokens(), transport: transport)
    do {
      _ = try await handshake.websocketURL()
      XCTFail("expected malformedResponse")
    } catch {
      XCTAssertEqual(error as? APIError, .malformedResponse)
    }
  }
}

/// Live text must not jump backwards mid-stream: a poll reads the quest as last persisted (up to a heartbeat
/// behind the socket), and a retry resets the server's reply slots. Only a settled turn may shorten it.
final class QuestTurnMonotonicReplyTests: XCTestCase {
  private let streaming = QuestTurn(
    id: "q1", prompt: "Hi", reply: "Hello there, how are", status: .running, createdAt: Date(timeIntervalSince1970: 0))

  func testARunningPollDoesNotShortenStreamedText() {
    let polled = QuestTurn(
      id: "q1", prompt: nil, reply: "Hello", status: .running, createdAt: Date(timeIntervalSince1970: 0))
    XCTAssertEqual(streaming.applying(polled: polled).reply, "Hello there, how are")
  }

  func testARunningFrameDoesNotShortenStreamedText() {
    let frame = ChatQuestFrame(questID: "q1", sessionID: "s1", reply: "Hel", status: .running)
    XCTAssertEqual(streaming.applying(frame).reply, "Hello there, how are")
  }

  func testLongerRunningUpdatesStillApply() {
    let frame = ChatQuestFrame(questID: "q1", sessionID: "s1", reply: "Hello there, how are you?", status: .running)
    XCTAssertEqual(streaming.applying(frame).reply, "Hello there, how are you?")
  }

  func testASettledUpdateIsAuthoritativeEvenWhenShorter() {
    let frame = ChatQuestFrame(questID: "q1", sessionID: "s1", reply: "Hello.", status: .done)
    XCTAssertEqual(streaming.applying(frame).reply, "Hello.")
    let polled = QuestTurn(
      id: "q1", prompt: nil, reply: "Hello.", status: .stopped, createdAt: Date(timeIntervalSince1970: 0))
    XCTAssertEqual(streaming.applying(polled: polled).reply, "Hello.")
  }

  private func frame(replies: [String], status: QuestTurn.Status = .running) -> ChatQuestFrame? {
    let quest: JSONObject = [
      "id": .string("q1"), "sessionId": .string("s1"), "status": .string(status.rawValue),
      "replies": .array(replies.map(JSONValue.string)),
    ]
    return ChatQuestFrame(ActionFrame(action: ChatQuestFrame.action, payload: ["quest": .object(quest)]))
  }

  private func stream(_ slots: [String]) -> QuestTurn {
    let start = QuestTurn(
      id: "q1", prompt: "Hi", reply: nil, status: .pending, createdAt: Date(timeIntervalSince1970: 0))
    return slots.reduce(start) { turn, slot in frame(replies: [slot]).map(turn.applying) ?? turn }
  }

  // Hiding the block shrinks the VISIBLE text once ```choices completes; the guard must measure the raw slots.
  func testAChoicesFenceArrivingInPiecesDoesNotFreezeOnTheBareFence() {
    let turn = stream(["Pick:\n\n```", "Pick:\n\n```choices\n{"])
    XCTAssertEqual(turn.reply, "Pick:")
  }

  func testAThinkTagArrivingInPiecesDoesNotFreezeOnThePartialTag() {
    let partial = stream(["<thi"])
    XCTAssertEqual(partial.reply, "<thi")
    let reasoning = stream(["<thi", "<think>weighing it"])
    XCTAssertNil(reasoning.reply)
    let answered = stream(["<thi", "<think>weighing it", "<think>weighing it</think>Answer"])
    XCTAssertEqual(answered.reply, "Answer")
  }

  func testARawShorterFrameStillCannotShortenTheText() {
    let turn = stream(["Hello there, how are", "Hello"])
    XCTAssertEqual(turn.reply, "Hello there, how are")
  }

  func testALaggingPollCannotShortenAFrameTurnButALongerOneApplies() {
    let streamed = stream(["Hello there, how are"])
    let behind = QuestTurn(id: "q1", prompt: nil, reply: "Hello", status: .running, createdAt: Date())
    XCTAssertEqual(streamed.applying(polled: behind).reply, "Hello there, how are")
    let ahead = QuestTurn(id: "q1", prompt: nil, reply: "Hello there, how are you", status: .running, createdAt: Date())
    XCTAssertEqual(streamed.applying(polled: ahead).reply, "Hello there, how are you")
  }
}
