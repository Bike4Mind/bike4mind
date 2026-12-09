import Foundation

/// Why a request to a host did not produce a result.
public enum HostRequestError: Error, Equatable, Sendable {
  /// The host answered with an error.
  case host(HostError)
  /// No answer arrived within the request's timeout.
  case timedOut(method: String)
  /// The connection closed before an answer arrived.
  case closed(method: String)
}

/// The requests one connection has sent and not yet seen answered, keyed by id.
///
/// - Ids are issued here, in order, from 1. A host's own requests carry `h:` string ids, so they never collide.
/// - `send` assigns the id and hands the request to `write` inside one actor turn, so requests reach the
///   transport in exactly the order `send` was called, which is the order the host sees them.
/// - A response is matched by id and resumes its caller; a timeout, a cancelled caller, a failed write and a
///   closed connection each settle their request exactly once, and never leave an entry behind.
public actor HostRequestTable {
  private struct Entry {
    let method: String
    let continuation: CheckedContinuation<JSONValue, any Error>
    var timeout: Task<Void, Never>?
  }

  private var entries: [HostRequestID: Entry] = [:]
  private var lastID = 0
  private var isClosed = false

  public init() {}

  /// Requests still waiting for an answer.
  public var pendingCount: Int { entries.count }

  /// Sends a request and waits for its result.
  /// - Parameters:
  ///   - write: hands the encoded request to the transport. It must only enqueue (not suspend), so order is kept.
  ///   - timeout: fails the request with `.timedOut` after this long; `nil` waits indefinitely.
  public func send(
    method: String, params: JSONValue? = nil, timeout: Duration? = nil,
    write: @Sendable (HostMessage) throws -> Void
  ) async throws -> JSONValue {
    try Task.checkCancellation()
    if isClosed { throw HostRequestError.closed(method: method) }
    lastID += 1
    let id = HostRequestID.number(lastID)
    let message = HostMessage.request(id: id, method: method, params: params)
    return try await withTaskCancellationHandler {
      try await withCheckedThrowingContinuation { continuation in
        var entry = Entry(method: method, continuation: continuation)
        if let timeout {
          entry.timeout = Task { [weak self] in
            try? await Task.sleep(for: timeout)
            guard !Task.isCancelled else { return }
            await self?.settle(id, with: .failure(HostRequestError.timedOut(method: method)))
          }
        }
        entries[id] = entry
        do {
          try write(message)
        } catch {
          settle(id, with: .failure(error))
        }
      }
    } onCancel: {
      Task { await self.settle(id, with: .failure(CancellationError())) }
    }
  }

  /// Typed call: encodes `params`, sends, and decodes the result.
  public func call<Params: Encodable & Sendable, Result: Decodable & Sendable>(
    _ method: HostMethod<Params, Result>, _ params: Params, timeout: Duration? = nil,
    write: @Sendable (HostMessage) throws -> Void
  ) async throws -> Result {
    let encoded = try HostPayload.encode(params)
    let result = try await send(method: method.name, params: encoded, timeout: timeout, write: write)
    return try HostPayload.decode(Result.self, method: method.name, from: result)
  }

  /// Settles the request a response answers. Returns false when no request waits under that id (a late answer
  /// to a request that already timed out, or an id this table never issued), which the caller may ignore.
  @discardableResult
  public func receive(_ message: HostMessage) -> Bool {
    switch message {
    case .success(let id, let result):
      return settle(id, with: .success(result))
    case .failure(let id?, let error):
      return settle(id, with: .failure(HostRequestError.host(error)))
    case .failure(nil, _), .request, .notification:
      return false
    }
  }

  /// Fails every waiting request because the connection closed, and empties the table. The table stays closed:
  /// a later `send` fails with `.closed` instead of waiting on a connection that is gone.
  public func failAll() {
    isClosed = true
    let waiting = entries
    entries.removeAll()
    for entry in waiting.values {
      entry.timeout?.cancel()
      entry.continuation.resume(throwing: HostRequestError.closed(method: entry.method))
    }
  }

  @discardableResult
  private func settle(_ id: HostRequestID, with outcome: Result<JSONValue, any Error>) -> Bool {
    guard let entry = entries.removeValue(forKey: id) else { return false }
    entry.timeout?.cancel()
    entry.continuation.resume(with: outcome)
    return true
  }
}
