import Foundation

/// Title search over the sessions already loaded in memory; there is no server-side notebook search yet.
public enum SessionSearch {
  /// The query without the whitespace around it; blank means "not searching".
  public static func normalized(_ query: String) -> String {
    query.trimmingCharacters(in: .whitespacesAndNewlines)
  }

  public static func isActive(_ query: String) -> Bool { !normalized(query).isEmpty }

  /// Sessions whose displayed title contains the query, ignoring case and diacritics. A blank query returns
  /// everything, in the original order.
  public static func filter(_ sessions: [SessionSummary], query: String) -> [SessionSummary] {
    let needle = normalized(query)
    guard !needle.isEmpty else { return sessions }
    return sessions.filter { $0.title.range(of: needle, options: [.caseInsensitive, .diacriticInsensitive]) != nil }
  }
}
