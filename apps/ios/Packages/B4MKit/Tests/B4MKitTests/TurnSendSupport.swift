import Foundation
import XCTest

@testable import B4MKit

/// Hands out the first token of a list; a rejected one is dropped for the next, like a refresh.
actor ScriptedTokens: AccessTokenProviding {
  private var tokens: [String]
  private(set) var rejections = 0

  init(_ tokens: [String]) { self.tokens = tokens }

  func accessToken() -> String { tokens[0] }

  func invalidateAccessToken(_ token: String) {
    if tokens.first == token, tokens.count > 1 { tokens.removeFirst() }
  }

  func sessionRejected() { rejections += 1 }

  func replace(with tokens: [String]) { self.tokens = tokens }
}

enum TurnFixtures {
  static let base = URL(string: "https://app.example.test")!

  /// Unsigned JWT carrying the `id` claim; `salt` makes a refreshed token for the same account differ.
  static func jwt(user: String, salt: String = "") -> String {
    func segment(_ object: [String: Any]) -> String {
      Base64URL.encode(try! JSONSerialization.data(withJSONObject: object, options: .sortedKeys))
    }
    let payload = segment(["id": user, "salt": salt, "exp": 4_000_000_000])
    return "\(segment(["alg": "HS256"])).\(payload).signature"
  }

  static func config(
    default defaultID: String = "model-default", recommended: [String] = [],
    available: [(id: String, type: String)] = [("model-default", "text")], superseded: [String]? = nil
  ) -> Data {
    var object: [String: Any] = [
      "models": [
        "default_id": defaultID, "recommended_ids": recommended,
        "available": available.map { ["id": $0.id, "type": $0.type] },
      ]
    ]
    if let superseded { object["catalog"] = ["superseded_models": superseded.map { ["id": $0] }] }
    return try! JSONSerialization.data(withJSONObject: object)
  }

  static func stream(questID: String = "q1", sessionID: String = "s1") -> Data {
    Data(
      """
      data: {"type":"meta","requestId":"r1"}

      data: {"type":"turn","quest_id":"\(questID)","session_id":"\(sessionID)"}

      data: {"type":"delta","quest_id":"\(questID)","slot":0,"text":"Hi"}

      """.utf8)
  }

  static func json(_ request: URLRequest) -> [String: Any] {
    (try? JSONSerialization.jsonObject(with: request.httpBody ?? Data()) as? [String: Any]) ?? [:]
  }

  static func ok(_ text: String) -> (status: Int, body: Data) { (200, Data(text.utf8)) }
}
