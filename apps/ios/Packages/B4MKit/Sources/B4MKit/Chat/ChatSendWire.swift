import Foundation

/// Hand-written wire format for sending a chat message: `POST /api/v1/sessions` (createSession) when a
/// conversation is new, then `POST /api/v1/turns` (createSessionTurn, sessionTurns.contract.ts), which
/// answers with an SSE stream.
///
/// Why hand-written: the turn route streams (the generated client buffers whole bodies) and the app sends
/// and reads only the few fields below. Keep it in sync with the contracts when either side changes.
enum ChatSendWire {
  struct TurnBody: Encodable, Equatable {
    /// The composer extras this app has always run with: no tools, mementos, agents or artifacts.
    struct Composer: Encodable, Equatable {
      let tools: [String] = []
      let enableMementos = false
      let enableAgents = false
      let enableArtifacts = false
      /// Repeats the attachments so they are not pinned to the session's knowledge.
      let messageOnlyFileIds: [String]?
    }

    let sessionId: String
    let message: String
    let model: String
    let messageFileIds: [String]?
    let composer: Composer

    enum CodingKeys: String, CodingKey {
      case sessionId = "session_id"
      case message, model
      case organizationId = "organization_id"
      case messageFileIds = "message_file_ids"
      case composer
    }

    func encode(to encoder: any Encoder) throws {
      var container = encoder.container(keyedBy: CodingKeys.self)
      try container.encode(sessionId, forKey: .sessionId)
      try container.encode(message, forKey: .message)
      try container.encode(model, forKey: .model)
      // An explicit null bills the user's personal credits; omitting it bills their home organization.
      try container.encodeNil(forKey: .organizationId)
      try container.encodeIfPresent(messageFileIds, forKey: .messageFileIds)
      try container.encode(composer, forKey: .composer)
    }
  }

  struct SessionBody: Encodable, Equatable {
    let name: String
    /// Same string as `name`: auto-naming skips a recently renamed session unless its name is a placeholder.
    let autoNamePlaceholder: String
  }

  private static func encode(_ value: some Encodable) throws -> Data {
    let encoder = JSONEncoder()
    encoder.outputFormatting = .sortedKeys
    return try encoder.encode(value)
  }

  /// Both file lists are omitted when nothing is attached.
  static func turnBody(sessionID: String, message: String, model: String, fileIDs: [String]) throws -> Data {
    let files = fileIDs.isEmpty ? nil : fileIDs
    return try encode(
      TurnBody(
        sessionId: sessionID, message: message, model: model, messageFileIds: files,
        composer: .init(messageOnlyFileIds: files)))
  }

  static func sessionBody(now: Date) throws -> Data {
    let name = newSessionName(now: now)
    return try encode(SessionBody(name: name, autoNamePlaceholder: name))
  }

  static func newSessionName(now: Date) -> String {
    let formatter = DateFormatter()
    formatter.locale = Locale(identifier: "en_US_POSIX")
    formatter.calendar = Calendar(identifier: .gregorian)
    formatter.timeZone = TimeZone(identifier: "UTC")
    formatter.dateFormat = "yyyy-MM-dd HH:mm"
    return "New chat - \(formatter.string(from: now)) UTC"
  }

  static func createdSessionID(status: Int, body: Data) throws -> String {
    guard status == 200 else { throw APIError(status: status) }
    struct Created: Decodable { let id: String }
    guard let created = try? JSONDecoder().decode(Created.self, from: body) else {
      throw APIError.malformedResponse
    }
    return created.id
  }

  private struct Event: Decodable {
    struct Refusal: Decodable {
      let message: String?
      let errorCode: String?

      enum CodingKeys: String, CodingKey {
        case message
        case errorCode = "error_code"
      }
    }

    let type: String?
    let questId: String?
    let sessionId: String?
    let refusal: Refusal?

    enum CodingKeys: String, CodingKey {
      case type, refusal
      case questId = "quest_id"
      case sessionId = "session_id"
    }
  }

  private static func event(inLine line: String) -> Event? {
    guard line.hasPrefix("data:") else { return nil }
    let payload = line.dropFirst(5).trimmingCharacters(in: .whitespaces)
    return try? JSONDecoder().decode(Event.self, from: Data(payload.utf8))
  }

  /// Reading stops at the `turn` event, or at an `error`, which ends the stream.
  static func endsRead(_ line: String) -> Bool {
    guard let type = event(inLine: line)?.type else { return false }
    return type == "turn" || type == "error"
  }

  /// A stream that errors or ends before its `turn` event is transient: the turn may or may not exist.
  static func receipt(status: Int, body: Data, sessionID: String) throws -> ChatSendReceipt {
    guard status == 200 else { throw APIError(status: status) }
    for line in String(decoding: body, as: UTF8.self).split(whereSeparator: \.isNewline) {
      guard let event = event(inLine: String(line)) else { continue }
      if event.type == "error" { break }
      if event.type == "turn", let questID = event.questId {
        if let refusal = event.refusal {
          return ChatSendReceipt(
            questID: questID, sessionID: event.sessionId ?? sessionID, kind: .error,
            errorCode: refusal.errorCode.flatMap(QuestTurn.ErrorCode.init(rawValue:)), message: refusal.message)
        }
        return ChatSendReceipt(questID: questID, sessionID: event.sessionId ?? sessionID)
      }
    }
    throw APIError.server(status: 502)
  }
}
