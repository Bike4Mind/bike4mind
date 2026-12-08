import Foundation
import Security

public struct KeychainError: Error, Equatable, Sendable {
  public let status: OSStatus

  public init(status: OSStatus) {
    self.status = status
  }

  /// The item exists but cannot be read yet: a launch before first unlock (push, Live Activity) gets
  /// `errSecInteractionNotAllowed`. Retrying once protected data is available succeeds.
  public var isTransient: Bool {
    status == errSecInteractionNotAllowed || status == errSecNotAvailable
  }
}

/// Generic-password Keychain item, readable after first unlock so background refreshes
/// (and, later, the share extension via `accessGroup`) work while the device is locked.
public struct KeychainTokenStore: SharedSessionRecoveryStorage {
  private let service: String
  private let account: String
  private let accessGroup: String?
  private let now: @Sendable () -> Date

  public init(
    service: String = "com.bike4mind.auth", account: String = "refreshToken", accessGroup: String? = nil,
    now: @escaping @Sendable () -> Date = Date.init
  ) {
    self.service = service
    self.account = account
    self.accessGroup = accessGroup
    self.now = now
  }

  /// Whether a failed operation against the shared access group should be retried app-private: only when a
  /// group was requested and the system rejected it for a missing entitlement (a signed build without
  /// Keychain Sharing). Every other failure is a real error and must surface.
  static func shouldFallBackToPrivate(status: OSStatus, accessGroup: String?) -> Bool {
    accessGroup != nil && status == errSecMissingEntitlement
  }

  private func itemQuery(sharedGroup: Bool) -> [String: Any] {
    var query: [String: Any] = [
      kSecClass as String: kSecClassGenericPassword,
      kSecAttrService as String: service,
      kSecAttrAccount as String: account,
    ]
    if sharedGroup, let accessGroup {
      query[kSecAttrAccessGroup as String] = accessGroup
    }
    return query
  }

  /// Same service and access group, separate item: never read as the live session.
  private var pendingRevocationItem: KeychainTokenStore {
    KeychainTokenStore(service: service, account: "\(account).pendingRevocations", accessGroup: accessGroup)
  }

  private var sessionIdentityItem: KeychainTokenStore {
    KeychainTokenStore(service: service, account: "\(account).sessionIdentity", accessGroup: accessGroup)
  }

  public func sharedSessionRecord() throws -> Data? {
    try sessionIdentityItem.refreshToken().map { Data($0.utf8) }
  }

  public func setSharedSessionRecord(_ data: Data?) throws {
    try sessionIdentityItem.setRefreshToken(data.map { String(decoding: $0, as: UTF8.self) })
  }

  public func withSharedSessionLock<Result>(_ operation: () throws -> Result) throws -> Result {
    try SharedSessionFileLock(url: SharedContainer.directory().appending(path: "AuthSession.lock"))
      .withLock(operation)
  }

  private func recoveryItem(_ suffix: String) -> KeychainTokenStore {
    KeychainTokenStore(service: service, account: "\(account).\(suffix)", accessGroup: accessGroup, now: now)
  }

  /// Omitting an access group searches ALL accessible groups. Enumerate all, never match-one twice.
  private func recoveryItems() throws -> [SharedSessionRecoveryItem] {
    var query = itemQuery(sharedGroup: false)
    query[kSecMatchLimit as String] = kSecMatchLimitAll
    query[kSecReturnAttributes as String] = true
    query[kSecReturnPersistentRef as String] = true
    var result: CFTypeRef?
    let status = SecItemCopyMatching(query as CFDictionary, &result)
    if status == errSecItemNotFound { return [] }
    guard status == errSecSuccess else { throw KeychainError(status: status) }
    guard let rows = result as? [[String: Any]] else { throw KeychainError(status: errSecDecode) }
    return try rows.map { row in
      guard let reference = row[kSecValuePersistentRef as String] as? Data else {
        throw KeychainError(status: errSecDecode)
      }
      let group = row[kSecAttrAccessGroup as String] as? String
      // Password match-all cannot return data. Fetch each enumerated item by exact reference instead.
      var exact: [String: Any] = [
        kSecClass as String: kSecClassGenericPassword,
        kSecMatchItemList as String: [reference],
        kSecMatchLimit as String: kSecMatchLimitOne,
        kSecReturnData as String: true,
      ]
      if let group { exact[kSecAttrAccessGroup as String] = group }
      var raw: CFTypeRef?
      let readStatus = SecItemCopyMatching(exact as CFDictionary, &raw)
      guard readStatus == errSecSuccess else { throw KeychainError(status: readStatus) }
      guard let value = raw as? Data else { throw KeychainError(status: errSecDecode) }
      return SharedSessionRecoveryItem(persistentReference: reference, accessGroup: group, value: value)
    }.sorted { $0.persistentReference.lexicographicallyPrecedes($1.persistentReference) }
  }

  private func exactRecoveryQuery(_ item: SharedSessionRecoveryItem) -> [String: Any] {
    var query: [String: Any] = [
      kSecClass as String: kSecClassGenericPassword,
      kSecMatchItemList as String: [item.persistentReference],
    ]
    if let group = item.accessGroup { query[kSecAttrAccessGroup as String] = group }
    return query
  }

  /// Update only enumerated references. Never use an unqualified SecItemUpdate as a private mirror.
  private func writeRecoveryItems(_ data: Data) throws {
    let existing = try recoveryItems()
    for item in existing {
      let status = SecItemUpdate(
        exactRecoveryQuery(item) as CFDictionary,
        [kSecValueData as String: data, kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly]
          as CFDictionary)
      guard status == errSecSuccess else { throw KeychainError(status: status) }
    }
    // Ensure a shared pointer where supported, so the app and extension see the same barrier.
    if let accessGroup, existing.contains(where: { $0.accessGroup == accessGroup }) { return }
    if accessGroup == nil, !existing.isEmpty { return }
    var attributes = itemQuery(sharedGroup: true)
    attributes[kSecValueData as String] = data
    attributes[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
    var status = SecItemAdd(attributes as CFDictionary, nil)
    if Self.shouldFallBackToPrivate(status: status, accessGroup: accessGroup) {
      // Existing accessible private pointer(s) have already been updated by exact reference.
      if !existing.isEmpty { return }
      attributes.removeValue(forKey: kSecAttrAccessGroup as String)
      status = SecItemAdd(attributes as CFDictionary, nil)
    }
    guard status == errSecSuccess else { throw KeychainError(status: status) }
  }

  public func sessionRecoverySource() throws -> SharedSessionRecoverySource {
    try SharedSessionRecoverySource(
      refreshTokens: recoveryItems(), sessionRecords: sessionIdentityItem.recoveryItems())
  }

  public func sessionRecoveryJournal() throws -> SharedSessionRecoveryJournal? {
    let journals = try recoveryItem("sessionRecovery.current").recoveryItems().map {
      try JSONDecoder().decode(SharedSessionRecoveryJournal.self, from: $0.value)
    }
    let prepared = journals.filter { $0.phase == .prepared }
    if let first = prepared.first {
      guard prepared.allSatisfy({ $0 == first }) else { throw SharedSessionError.invalidRecord }
      return first
    }
    return journals.first
  }

  public func saveSessionRecoveryJournal(_ journal: SharedSessionRecoveryJournal) throws {
    let data = try JSONEncoder().encode(journal)
    try recoveryItem("sessionRecovery.\(journal.id.uuidString)").writeRecoveryItems(data)
    try recoveryItem("sessionRecovery.current").writeRecoveryItems(data)
  }

  public func archiveCaptureForSessionRecovery(id: UUID) throws {
    try FileUploadJobStore(directory: SharedContainer.directory()).archiveForSessionRecovery(id: id)
  }

  public func clearSessionRecoverySource(_ expected: SharedSessionRecoverySource) throws {
    let current = try sessionRecoverySource()
    guard expected.permitsPartialClear(current) else { throw SharedSessionError.changed }
    for item in current.refreshTokens + current.sessionRecords {
      let status = SecItemDelete(exactRecoveryQuery(item) as CFDictionary)
      guard status == errSecSuccess || status == errSecItemNotFound else { throw KeychainError(status: status) }
    }
  }

  public func pendingRevocations() throws -> [PendingRevocation] {
    try withSharedSessionLock {
      guard let json = try pendingRevocationItem.refreshToken() else { return [] }
      return try PendingRevocationCodec.load(Data(json.utf8), now: now()) { data in
        try pendingRevocationItem.setRefreshToken(String(decoding: data, as: UTF8.self))
      }
    }
  }

  public func setPendingRevocations(_ revocations: [PendingRevocation]) throws {
    try withSharedSessionLock {
      guard !revocations.isEmpty else {
        try pendingRevocationItem.setRefreshToken(nil)
        return
      }
      let json = String(decoding: try JSONEncoder().encode(revocations), as: UTF8.self)
      try pendingRevocationItem.setRefreshToken(json)
    }
  }

  public func refreshToken() throws -> String? {
    do {
      return try readToken(sharedGroup: true)
    } catch let error as KeychainError
      where Self.shouldFallBackToPrivate(status: error.status, accessGroup: accessGroup)
    {
      return try readToken(sharedGroup: false)
    }
  }

  public func setRefreshToken(_ token: String?) throws {
    guard let token else {
      try deleteToken()
      return
    }
    do {
      try writeToken(token, sharedGroup: true)
    } catch let error as KeychainError
      where Self.shouldFallBackToPrivate(status: error.status, accessGroup: accessGroup)
    {
      try writeToken(token, sharedGroup: false)
    }
  }

  private func readToken(sharedGroup: Bool) throws -> String? {
    try readData(sharedGroup: sharedGroup).map { String(decoding: $0, as: UTF8.self) }
  }

  private func readData(sharedGroup: Bool) throws -> Data? {
    var query = itemQuery(sharedGroup: sharedGroup)
    query[kSecReturnData as String] = true
    query[kSecMatchLimit as String] = kSecMatchLimitOne

    var result: CFTypeRef?
    let status = SecItemCopyMatching(query as CFDictionary, &result)
    switch status {
    case errSecSuccess:
      guard let data = result as? Data else { throw KeychainError(status: errSecDecode) }
      return data
    case errSecItemNotFound:
      return nil
    default:
      throw KeychainError(status: status)
    }
  }

  /// Clears both locations so a session written app-private (no entitlement) cannot outlive sign-out.
  private func deleteToken() throws {
    for sharedGroup in accessGroup == nil ? [false] : [true, false] {
      let status = SecItemDelete(itemQuery(sharedGroup: sharedGroup) as CFDictionary)
      let tolerated =
        status == errSecSuccess || status == errSecItemNotFound
        || (sharedGroup && Self.shouldFallBackToPrivate(status: status, accessGroup: accessGroup))
      guard tolerated else { throw KeychainError(status: status) }
    }
  }

  private func writeToken(_ token: String, sharedGroup: Bool) throws {
    try writeData(Data(token.utf8), sharedGroup: sharedGroup)
  }

  private func writeData(_ data: Data, sharedGroup: Bool) throws {
    let base = itemQuery(sharedGroup: sharedGroup)
    // ThisDeviceOnly: a rotating refresh token must not ride an encrypted backup onto a second device,
    // where both copies would race to rotate it. After-first-unlock still lets the share extension and
    // background refreshes read it. The update rewrites the attribute on items stored before this change.
    let attributes: [String: Any] = [
      kSecValueData as String: data,
      kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
    ]
    let updateStatus = SecItemUpdate(base as CFDictionary, attributes as CFDictionary)
    if updateStatus == errSecSuccess { return }
    guard updateStatus == errSecItemNotFound else { throw KeychainError(status: updateStatus) }

    let addStatus = SecItemAdd(base.merging(attributes) { $1 } as CFDictionary, nil)
    guard addStatus == errSecSuccess else { throw KeychainError(status: addStatus) }
  }
}
