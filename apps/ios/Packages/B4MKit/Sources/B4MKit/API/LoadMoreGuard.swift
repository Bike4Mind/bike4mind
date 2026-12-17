import Foundation

/// Tags each "load more" with the list it started against, so a page that resolves after a refresh
/// replaced the list is dropped instead of appended onto the new first page. A dropped load-more arms one
/// retry, which the view model runs once it is idle, so the next page still arrives without another scroll.
///
/// Call `listReplaced()` when a refresh actually replaces the rows, not when it starts: a failed refresh
/// keeps the old pages, so a page still in flight belongs to them.
public struct LoadMoreGuard: Sendable {
  public struct Ticket: Equatable, Sendable {
    fileprivate let epoch: Int
  }

  public private(set) var epoch = 0
  /// Tickets older than this were started before `cancel()` and never arm a retry.
  private var floor = 0
  private var retryArmed = false

  public init() {}

  public func begin() -> Ticket { Ticket(epoch: epoch) }

  public mutating func listReplaced() { epoch += 1 }

  /// The list was thrown away (e.g. the account changed): drop in-flight pages without retrying them.
  public mutating func cancel() {
    epoch += 1
    floor = epoch
    retryArmed = false
  }

  /// `true` when the page for `ticket` still belongs to the list; otherwise drops it and arms one retry.
  public mutating func accept(_ ticket: Ticket) -> Bool {
    if ticket.epoch == epoch { return true }
    if ticket.epoch >= floor { retryArmed = true }
    return false
  }

  public var isRetryArmed: Bool { retryArmed }

  /// Returns whether a retry was armed, and disarms it.
  public mutating func takeRetry() -> Bool {
    defer { retryArmed = false }
    return retryArmed
  }

  /// A cancelled URLSession request surfaces as `APIError.offline` (AuthorizedRequester maps every URLError),
  /// so the task's own cancellation flag is the reliable signal that a view went away, not a real failure.
  public static func isCancellation(_ error: any Error) -> Bool {
    Task.isCancelled || error is CancellationError
  }
}
