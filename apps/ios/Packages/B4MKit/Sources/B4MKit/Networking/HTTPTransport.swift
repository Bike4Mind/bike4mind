import Foundation

/// The single seam between B4MKit and the network. Tests substitute a fake so no suite touches a socket.
public protocol HTTPTransport: Sendable {
  func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse)
  /// For a streaming route: returns the body read up to and including the first line `until` accepts, then
  /// stops reading. A non-200 answer is read whole. Lines are rejoined with newlines.
  func send(_ request: URLRequest, until: @Sendable (String) -> Bool) async throws -> (Data, HTTPURLResponse)
}

extension HTTPTransport {
  public func send(
    _ request: URLRequest, until: @Sendable (String) -> Bool
  ) async throws -> (
    Data, HTTPURLResponse
  ) {
    try await send(request)
  }
}

public struct URLSessionTransport: HTTPTransport {
  private let session: URLSession
  private let accountSignal: AccountDeletionSignal
  private let identity: ClientIdentity
  private let upgradeSignal: ClientUpgradeSignal

  public init(
    session: URLSession = .shared, accountSignal: AccountDeletionSignal = .shared,
    identity: ClientIdentity = .current, upgradeSignal: ClientUpgradeSignal = .shared
  ) {
    self.session = session
    self.accountSignal = accountSignal
    self.identity = identity
    self.upgradeSignal = upgradeSignal
  }

  public func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
    let (data, response) = try await session.data(for: identified(request))
    guard let httpResponse = response as? HTTPURLResponse else {
      throw URLError(.badServerResponse)
    }
    report(httpResponse, body: data)
    return (data, httpResponse)
  }

  public func send(
    _ request: URLRequest, until: @Sendable (String) -> Bool
  ) async throws -> (
    Data, HTTPURLResponse
  ) {
    let (bytes, response) = try await session.bytes(for: identified(request))
    guard let httpResponse = response as? HTTPURLResponse else {
      throw URLError(.badServerResponse)
    }
    // A turn keeps running server-side once the stream is cancelled, so the task is cancelled at the match.
    defer { bytes.task.cancel() }
    var body = Data()
    if httpResponse.statusCode == 200 {
      var lines: [String] = []
      for try await line in bytes.lines {
        lines.append(line)
        if until(line) { break }
      }
      body = Data(lines.joined(separator: "\n").utf8)
    } else {
      for try await byte in bytes { body.append(byte) }
    }
    report(httpResponse, body: body)
    return (body, httpResponse)
  }

  private func identified(_ request: URLRequest) -> URLRequest {
    // Every client (generated, hand-written, auth, realtime ticket) sends through here, so the client
    // identity is declared once for all of them.
    var request = request
    identity.apply(to: &request)
    return request
  }

  private func report(_ response: HTTPURLResponse, body: Data) {
    // Every client shares this transport, so one check here routes a pending-deletion account to the
    // restore screen no matter which call noticed first.
    if let notice = AccountDeletionPendingDetector.notice(status: response.statusCode, body: body) {
      accountSignal.report(notice)
    }
    if let notice = ClientUpgradeDetector.notice(status: response.statusCode, body: body) {
      upgradeSignal.report(notice)
    }
  }
}
