import Foundation

/// Exact Keychain item identity and original raw bytes, independent of a wildcard query's order.
public struct SharedSessionRecoveryItem: Codable, Equatable, Sendable {
  public let persistentReference: Data
  public let accessGroup: String?
  public let value: Data

  public init(persistentReference: Data, accessGroup: String?, value: Data) {
    self.persistentReference = persistentReference
    self.accessGroup = accessGroup
    self.value = value
  }
}

public struct SharedSessionRecoverySource: Codable, Equatable, Sendable {
  public let refreshTokens: [SharedSessionRecoveryItem]
  public let sessionRecords: [SharedSessionRecoveryItem]

  public init(refreshTokens: [SharedSessionRecoveryItem], sessionRecords: [SharedSessionRecoveryItem]) {
    self.refreshTokens = refreshTokens
    self.sessionRecords = sessionRecords
  }

  /// A crash may have deleted a subset of the original items, never added/changed another item.
  public func permitsPartialClear(_ current: Self) -> Bool {
    func matches(_ expected: [SharedSessionRecoveryItem], _ actual: [SharedSessionRecoveryItem]) -> Bool {
      guard Set(expected.map(\.persistentReference)).count == expected.count,
        Set(actual.map(\.persistentReference)).count == actual.count
      else { return false }
      let originals = Dictionary(uniqueKeysWithValues: expected.map { ($0.persistentReference, $0) })
      return actual.allSatisfy { originals[$0.persistentReference] == $0 }
    }
    return matches(refreshTokens, current.refreshTokens) && matches(sessionRecords, current.sessionRecords)
  }
}

public struct SharedSessionRecoveryJournal: Codable, Equatable, Sendable {
  public enum Phase: String, Codable, Equatable, Sendable { case prepared, completed }

  public let id: UUID
  public let source: SharedSessionRecoverySource
  public var phase: Phase

  public init(id: UUID, source: SharedSessionRecoverySource, phase: Phase) {
    self.id = id
    self.source = source
    self.phase = phase
  }
}

/// Optional capability. Existing TokenStore/SharedSessionStorage adapters gain no required methods.
/// All methods are called while holding withSharedSessionLock. Journals contain credentials and must
/// remain in protected storage; completed archives must survive subsequent recoveries and sign-out.
public protocol SharedSessionRecoveryStorage: SharedSessionStorage {
  func sessionRecoverySource() throws -> SharedSessionRecoverySource
  func sessionRecoveryJournal() throws -> SharedSessionRecoveryJournal?
  func saveSessionRecoveryJournal(_ journal: SharedSessionRecoveryJournal) throws
  func archiveCaptureForSessionRecovery(id: UUID) throws
  /// Clear only original or already-cleared copies; reject any unrelated replacement.
  func clearSessionRecoverySource(_ expected: SharedSessionRecoverySource) throws
}

struct SharedSessionRecoveryConsent: Equatable, Sendable {
  let source: SharedSessionRecoverySource
  let preparedID: UUID?
}
