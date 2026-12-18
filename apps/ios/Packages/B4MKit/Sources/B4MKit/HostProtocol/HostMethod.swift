import Foundation

/// The capability (and the protocol minor it first appeared in) a host must advertise before a method may be
/// called. The phone declares no client capabilities of its own, so it calls only what the host serves.
public struct HostMethodRequirement: Hashable, Sendable {
  public let capability: String
  public let sinceMinor: Int

  public init(capability: String, sinceMinor: Int) {
    self.capability = capability
    self.sinceMinor = sinceMinor
  }
}

/// A host method with its parameter and result types. The descriptors live in `HostMethods`, generated from
/// the protocol schema.
public struct HostMethod<Params: Encodable & Sendable, Result: Decodable & Sendable>: Sendable {
  public let name: String
  /// `nil` for methods every host serves.
  public let requirement: HostMethodRequirement?

  public init(name: String, requirement: HostMethodRequirement? = nil) {
    self.name = name
    self.requirement = requirement
  }
}

/// Failure to turn a message's raw JSON into a typed payload.
public enum HostPayloadError: Error, Equatable, Sendable {
  /// The message carried no `params` / `result` where its method needs one.
  case missingPayload(method: String)
  /// The payload did not match the generated type; `reason` is the decoder's description.
  case malformedPayload(method: String, reason: String)
}

public enum HostPayload {
  /// Decodes `value` as `Payload`. Used for notifications and for responses.
  public static func decode<Payload: Decodable>(
    _ type: Payload.Type, method: String, from value: JSONValue?
  ) throws -> Payload {
    guard let value else { throw HostPayloadError.missingPayload(method: method) }
    do {
      return try JSONDecoder().decode(Payload.self, from: JSONEncoder().encode(value))
    } catch {
      throw HostPayloadError.malformedPayload(method: method, reason: String(describing: error))
    }
  }

  /// Encodes request params into the tree an envelope carries.
  public static func encode<Payload: Encodable>(_ payload: Payload) throws -> JSONValue {
    try JSONDecoder().decode(JSONValue.self, from: JSONEncoder().encode(payload))
  }
}

/// A key for objects whose fields are not all known up front (open payloads and tagged unions).
struct HostDynamicKey: CodingKey {
  let stringValue: String
  var intValue: Int? { nil }

  init(stringValue: String) { self.stringValue = stringValue }
  init?(intValue: Int) { nil }

  static func named(_ name: String) -> HostDynamicKey { HostDynamicKey(stringValue: name) }
}
