import Foundation

/// Picks the model a turn is sent with: the server's default, or the closest usable text model when the
/// account cannot call it (a paid-only default, or one whose provider a self-hosted server has no key for). Cached per account, because one `APIClient` outlives a sign-out.
actor DefaultChatModel {
  static let cacheLifetime: TimeInterval = 5 * 60

  private struct Entry {
    let account: String
    let model: String
    let expiresAt: Date
  }

  private struct Config: Decodable {
    struct Model: Decodable {
      let id: String
      let type: String
    }
    struct Models: Decodable {
      let defaultId: String
      let recommendedIds: [String]
      let available: [Model]
    }
    struct Catalog: Decodable {
      struct Superseded: Decodable { let id: String }
      let supersededModels: [Superseded]
    }
    let models: Models
    let catalog: Catalog?
  }

  private let requester: AuthorizedRequester
  private let now: @Sendable () -> Date
  private var entry: Entry?
  /// Bumped by `invalidate()` so a fetch already in flight cannot put a stale answer back.
  private var generation = 0

  init(requester: AuthorizedRequester, now: @escaping @Sendable () -> Date = { Date() }) {
    self.requester = requester
    self.now = now
  }

  func invalidate() {
    entry = nil
    generation += 1
  }

  func modelID(requester admittedRequester: AuthorizedRequester? = nil) async throws -> String {
    let requester = admittedRequester ?? self.requester
    var model = ""
    for _ in 0..<2 {
      let account = (try? await requester.tokens.accessToken()).flatMap(AccessToken.userID(ofJWT:))
      if let account, let entry, entry.account == account, entry.expiresAt > now() { return entry.model }

      let started = generation
      // Turns explicitly bill personal credits, so use the model catalog for the same payer.
      let response = try await requester.send(
        method: "GET", path: "api/v1/client-config", query: [URLQueryItem(name: "billing_scope", value: "personal")])
      guard response.status == 200 else { throw APIError(status: response.status) }
      model = try Self.pick(from: response.body)
      // Keyed by the token that fetched it, so an account switch mid-fetch cannot file it under the old one.
      let answered = response.token.flatMap(AccessToken.userID(ofJWT:))
      if let answered, generation == started {
        entry = Entry(account: answered, model: model, expiresAt: now().addingTimeInterval(Self.cacheLifetime))
      }
      if answered == account { break }
    }
    return model
  }

  private static func pick(from body: Data) throws -> String {
    let decoder = JSONDecoder()
    decoder.keyDecodingStrategy = .convertFromSnakeCase
    guard let config = try? decoder.decode(Config.self, from: body) else { throw APIError.malformedResponse }
    let models = config.models
    let text = models.available.filter { $0.type == "text" && !isLikelyEmbeddingModel($0.id) }.map(\.id)
    // The server runs a retired default on its successor, so that one still goes out as is.
    let isRetired = config.catalog?.supersededModels.contains { $0.id == models.defaultId } ?? false
    if isRetired || text.contains(models.defaultId) { return models.defaultId }
    // With nothing usable the default still goes out, so the server gives the refusal.
    return models.recommendedIds.first(where: text.contains) ?? text.first ?? models.defaultId
  }

  /// Local embedding models are listed as `text` but answer a chat with nothing. Keep in sync with
  /// `isLikelyEmbeddingModel` in packages/server-utils/src/utils/chatCompletionDefaults.ts.
  private static func isLikelyEmbeddingModel(_ id: String) -> Bool {
    let id = id.lowercased()
    return ["embed", "bge-", "bge:", "minilm"].contains { id.contains($0) }
  }
}
