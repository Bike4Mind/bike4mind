import Foundation
import Security
import XCTest

@testable import B4MKit

/// Real Security.framework tests, confined to a random test service. Never touch production capture.
final class KeychainRecoveryItemTests: XCTestCase {
  private func base(_ service: String, account: String) -> [String: Any] {
    [
      kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: service,
      kSecAttrAccount as String: account,
    ]
  }

  private func add(_ service: String, account: String, group: String?, value: Data) throws {
    var attributes = base(service, account: account)
    attributes[kSecValueData as String] = value
    attributes[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
    if let group { attributes[kSecAttrAccessGroup as String] = group }
    let status = SecItemAdd(attributes as CFDictionary, nil)
    guard status == errSecSuccess else { throw KeychainError(status: status) }
  }

  private func removeService(_ service: String) {
    SecItemDelete([kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: service] as CFDictionary)
  }

  private func exact(_ item: SharedSessionRecoveryItem) -> [String: Any] {
    var query: [String: Any] = [
      kSecClass as String: kSecClassGenericPassword, kSecMatchItemList as String: [item.persistentReference],
    ]
    if let group = item.accessGroup { query[kSecAttrAccessGroup as String] = group }
    return query
  }

  func testRealKeychainArchivesRawBytesAndClearsOnlyCapturedItems() throws {
    let service = "com.bike4mind.tests.recovery.\(UUID())"
    defer { removeService(service) }
    let token = Data([0xff, 0x00, 1])
    let record = Data([0xfe, 0x00, 2])
    do {
      try add(service, account: "refreshToken", group: nil, value: token)
      try add(service, account: "refreshToken.sessionIdentity", group: nil, value: record)
    } catch let error as KeychainError where error.status == errSecMissingEntitlement {
      throw XCTSkip("Security.framework unavailable to this test host")
    }
    let store = KeychainTokenStore(service: service)
    try store.withSharedSessionLock {
      let original = try store.sessionRecoverySource()
      XCTAssertEqual(original.refreshTokens.map(\.value), [token])
      XCTAssertEqual(original.sessionRecords.map(\.value), [record])
      XCTAssertFalse(try XCTUnwrap(original.refreshTokens.first).persistentReference.isEmpty)
      let journal = SharedSessionRecoveryJournal(id: UUID(), source: original, phase: .prepared)
      try store.saveSessionRecoveryJournal(journal)
      XCTAssertEqual(try store.sessionRecoveryJournal(), journal)
      try store.clearSessionRecoverySource(original)
      let empty = try store.sessionRecoverySource()
      XCTAssertTrue(empty.refreshTokens.isEmpty)
      XCTAssertTrue(empty.sessionRecords.isEmpty)
      var completed = journal
      completed.phase = .completed
      try store.saveSessionRecoveryJournal(completed)
      XCTAssertEqual(try store.sessionRecoveryJournal()?.source, original)
      XCTAssertEqual(try store.sessionRecoveryJournal()?.phase, .completed)
    }
  }

  /// Hosted runner must provide TWO entitled groups; absence is an explicit coverage skip, not a pass.
  func testDistinctEntitledGroupsAreBothCapturedAndReplacementIsNotDeleted() throws {
    let groups = Array(
      Set(
        (ProcessInfo.processInfo.environment["B4M_KEYCHAIN_RECOVERY_TEST_GROUPS"] ?? "")
          .split(separator: ",").map(String.init))
    ).sorted()
    guard groups.count == 2 else { throw XCTSkip("Requires two explicitly configured entitled Keychain groups") }
    let service = "com.bike4mind.tests.recovery.groups.\(UUID())"
    defer { removeService(service) }
    for (index, group) in groups.enumerated() {
      // Explicitly configured but unavailable entitlements are a failure, not a silent skip.
      try add(service, account: "refreshToken", group: group, value: Data([UInt8(index), 0xff]))
      try add(service, account: "refreshToken.sessionIdentity", group: group, value: Data([UInt8(index), 0xfe]))
    }
    let store = KeychainTokenStore(service: service, accessGroup: groups[0])
    try store.withSharedSessionLock {
      let original = try store.sessionRecoverySource()
      XCTAssertEqual(Set(original.refreshTokens.compactMap(\.accessGroup)), Set(groups))
      XCTAssertEqual(Set(original.sessionRecords.compactMap(\.accessGroup)), Set(groups))
      XCTAssertEqual(original.refreshTokens.count, 2)
      XCTAssertEqual(original.sessionRecords.count, 2)
      for (index, group) in groups.enumerated() {
        XCTAssertEqual(original.refreshTokens.first { $0.accessGroup == group }?.value, Data([UInt8(index), 0xff]))
        XCTAssertEqual(original.sessionRecords.first { $0.accessGroup == group }?.value, Data([UInt8(index), 0xfe]))
      }
      let replaced = try XCTUnwrap(original.refreshTokens.first)
      let changed = Data("newer-credential".utf8)
      XCTAssertEqual(
        SecItemUpdate(exact(replaced) as CFDictionary, [kSecValueData as String: changed] as CFDictionary),
        errSecSuccess)
      let before = try store.sessionRecoverySource()
      XCTAssertThrowsError(try store.clearSessionRecoverySource(original))
      XCTAssertEqual(try store.sessionRecoverySource(), before)
      XCTAssertEqual(
        before.refreshTokens.first { $0.persistentReference == replaced.persistentReference }?.value, changed)
      // An actually captured partial deletion is retryable, without broadening to a wildcard delete.
      let removed = try XCTUnwrap(before.refreshTokens.first)
      XCTAssertEqual(SecItemDelete(exact(removed) as CFDictionary), errSecSuccess)
      try store.clearSessionRecoverySource(before)
      XCTAssertTrue(try store.sessionRecoverySource().refreshTokens.isEmpty)
      XCTAssertTrue(try store.sessionRecoverySource().sessionRecords.isEmpty)
    }
  }
}
