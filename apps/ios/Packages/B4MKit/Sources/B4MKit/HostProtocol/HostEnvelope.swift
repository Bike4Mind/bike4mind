import Foundation

/// A request id. A client numbers its own requests with integers; a host that asks the client something
/// uses string ids prefixed `h:`, so the two never collide on one stream.
public enum HostRequestID: Hashable, Sendable, Codable {
  case number(Int)
  case string(String)

  /// Prefix of every id a host issues (protocol 1.6).
  public static let hostIssuedPrefix = "h:"

  public var isHostIssued: Bool {
    if case .string(let value) = self { return value.hasPrefix(Self.hostIssuedPrefix) }
    return false
  }

  public init(from decoder: any Decoder) throws {
    let container = try decoder.singleValueContainer()
    if let value = try? container.decode(Int.self) {
      self = .number(value)
    } else if let value = try? container.decode(String.self) {
      self = .string(value)
    } else {
      throw DecodingError.dataCorruptedError(in: container, debugDescription: "A request id is a string or an integer")
    }
  }

  public func encode(to encoder: any Encoder) throws {
    var container = encoder.singleValueContainer()
    switch self {
    case .number(let value): try container.encode(value)
    case .string(let value): try container.encode(value)
    }
  }
}

/// The `error` member of a failure response.
public struct HostError: Error, Codable, Hashable, Sendable {
  public let code: Int
  public let message: String
  public let data: JSONValue?

  public init(code: Int, message: String, data: JSONValue? = nil) {
    self.code = code
    self.message = message
    self.data = data
  }
}

/// One JSON-RPC 2.0 message of the host protocol, classified like the host's own envelope parser for every shape
/// a host emits: a message with `method` and `id` is a request, with `method` and no `id` a notification, with
/// `result` a success and with `error` a failure (its `id` key present, null when unreadable). Anything else, or
/// a `jsonrpc` other than "2.0", does not decode. A `null` `params` or `error.data` reads as absent.
public enum HostMessage: Hashable, Sendable, Codable {
  case request(id: HostRequestID, method: String, params: JSONValue?)
  case notification(method: String, params: JSONValue?)
  case success(id: HostRequestID, result: JSONValue)
  /// `id` is nil when the request it answers was too malformed to read an id from.
  case failure(id: HostRequestID?, error: HostError)

  private enum Key: String, CodingKey {
    case jsonrpc, id, method, params, result, error
  }

  private static let version = "2.0"

  public init(from decoder: any Decoder) throws {
    let container = try decoder.container(keyedBy: Key.self)
    let version = try container.decode(String.self, forKey: .jsonrpc)
    guard version == Self.version else {
      throw DecodingError.dataCorruptedError(
        forKey: .jsonrpc, in: container, debugDescription: "Unsupported jsonrpc version \(version)")
    }
    if container.contains(.method) {
      let method = try container.decode(String.self, forKey: .method)
      let params = try container.decodeIfPresent(JSONValue.self, forKey: .params)
      if container.contains(.id) {
        self = .request(id: try container.decode(HostRequestID.self, forKey: .id), method: method, params: params)
      } else {
        self = .notification(method: method, params: params)
      }
    } else if container.contains(.error) {
      if container.contains(.result) {
        throw DecodingError.dataCorruptedError(
          forKey: .result, in: container, debugDescription: "A response carries a result or an error, not both")
      }
      guard container.contains(.id) else {
        throw DecodingError.dataCorruptedError(
          forKey: .id, in: container, debugDescription: "A failure response needs an id (or null)")
      }
      let id = try container.decodeIfPresent(HostRequestID.self, forKey: .id)
      self = .failure(id: id, error: try container.decode(HostError.self, forKey: .error))
    } else if container.contains(.result) {
      self = .success(
        id: try container.decode(HostRequestID.self, forKey: .id),
        result: try container.decode(JSONValue.self, forKey: .result))
    } else {
      throw DecodingError.dataCorruptedError(
        in: try decoder.singleValueContainer(), debugDescription: "Not a request, notification or response")
    }
  }

  public func encode(to encoder: any Encoder) throws {
    var container = encoder.container(keyedBy: Key.self)
    try container.encode(Self.version, forKey: .jsonrpc)
    switch self {
    case .request(let id, let method, let params):
      try container.encode(id, forKey: .id)
      try container.encode(method, forKey: .method)
      try container.encodeIfPresent(params, forKey: .params)
    case .notification(let method, let params):
      try container.encode(method, forKey: .method)
      try container.encodeIfPresent(params, forKey: .params)
    case .success(let id, let result):
      try container.encode(id, forKey: .id)
      try container.encode(result, forKey: .result)
    case .failure(let id, let error):
      if let id {
        try container.encode(id, forKey: .id)
      } else {
        try container.encodeNil(forKey: .id)
      }
      try container.encode(error, forKey: .error)
    }
  }

  /// Parses one message from its JSON bytes.
  public static func decode(_ data: Data) throws -> HostMessage {
    try JSONDecoder().decode(HostMessage.self, from: data)
  }

  /// The message as JSON bytes, one frame's payload.
  public func encoded() throws -> Data {
    let encoder = JSONEncoder()
    encoder.outputFormatting = [.withoutEscapingSlashes]
    return try encoder.encode(self)
  }
}
