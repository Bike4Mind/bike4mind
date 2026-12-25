import { IBaseRepository, IMongoDocument } from '.';
import { CreditHolderType } from './CreditHolderTypes';
import type { MonthlySpendMeter } from './MonthlySpendCapTypes';

export enum ApiKeyScope {
  READ_NOTEBOOKS = 'notebooks:read',
  WRITE_NOTEBOOKS = 'notebooks:write',
  READ_FILES = 'files:read',
  WRITE_FILES = 'files:write',
  AI_GENERATE = 'ai:generate',
  /**
   * Only the Decisions API (`POST /api/v1/decisions`, `GET /api/v1/decision-models`): typed questions answered
   * with probabilities. `ai:generate` also opens these routes. Not confined, so like `me:read` it also passes
   * scope-less routes; an image sent by `file_id` additionally needs `files:read`.
   */
  AI_DECIDE = 'ai:decide',
  AI_CHAT = 'ai:chat',
  READ_PROJECTS = 'projects:read',
  WRITE_PROJECTS = 'projects:write',
  /** List and read the key owner's agents (and agents shared with them). */
  READ_AGENTS = 'agents:read',
  /**
   * Create, update, delete and fund agents, manage their embed keys, and run the
   * agent-authoring assistants (description/avatar/system-prompt/field generation),
   * which spend the owner's credits on the agent's behalf.
   */
  WRITE_AGENTS = 'agents:write',
  /** Authorizes only the cc-bridge WS actions (cc_agent_register /
   *  cc_agent_event / cc_agent_disconnect). Keys with this scope CANNOT
   *  call chat/completions - a leaked bridge key has the narrow blast
   *  radius of a sprite-spawning credential, not a billable AI key. */
  CC_BRIDGE = 'cc-bridge:connect',
  /**
   * Read the key owner's OWN commercial state - tier, credit balance, entitlement
   * keys - via `GET /api/v1/me`. Split from the AI scopes on purpose: a key minted
   * to generate text has no business enumerating what its owner has paid for. It
   * reaches only `GET /api/v1/me` and its balance-only subset `GET /api/v1/credits`
   * (which the AI scopes also open, since spend needs a pre-flight check), so it
   * carries the `:read` suffix that puts it in the New-Key modal's read-only preset.
   */
  ME_READ = 'me:read',
  ADMIN = 'admin:*',
  /**
   * Create and delete throwaway test-persona accounts (POST/DELETE /api/v1/personas). Offered only to
   * admins and developer-tagged users, and re-checked against the key owner on every call.
   */
  PERSONAS_MINT = 'personas:mint',
  MARKETING_REPORTS_READ = 'marketing-reports:read',
  MARKETING_REPORTS_WRITE = 'marketing-reports:write',
  /** Server-to-server ingest scope for Overwatch analytics. Admin-provisioned only - never shown in user-facing key creation UI. */
  OVERWATCH_INGEST_WRITE = 'overwatch-ingest:write',
  /** Server-to-server credit grants for partner games. Admin-provisioned only - never shown in user-facing key creation UI. */
  REWARDS_GRANT = 'rewards:grant',
  /**
   * Draft, preview, test and send Email Marketing campaigns to internal staff (pages/api/admin/email). Admin-provisioned
   * only. The key acts with its owner's `email:manage` admin permission alone, never `email:send`, and any send it makes
   * must reach an internal-only audience (campaignSendSafeguards.ts).
   */
  EMAIL_CAMPAIGNS_WRITE = 'email-campaigns:write',
  /** Authorizes only embedded-widget chat against the single agent the key is
   *  bound to (`agentId`). Like CC_BRIDGE, a leaked embed key has a narrow blast
   *  radius: it can talk to one agent from allow-listed origins, nothing else. */
  EMBED_CHAT = 'embed:chat',
  /** Read a Hearth channel list and replay its events. Read-only: it cannot
   *  advance an actor cursor, because consuming events out from under a
   *  legitimate agent reader is a denial of context, not a read. */
  HEARTH_READ = 'hearth:read',
  /** Append Hearth events, create channels, and advance actor cursors. */
  HEARTH_WRITE = 'hearth:write',
  /**
   * Read data lakes and their contents: list/browse lakes (including keyword search over
   * articles), read a lake's health, spend, batches, and access view. Split from
   * {@link DATALAKE_WRITE} so a key handed to an agent can look at a lake without being able to
   * change one. A retrieval query that spends LLM/search budget (semantic search, the RLM answer
   * endpoint) needs {@link DATALAKE_QUERY} instead: this scope does not imply it, though a
   * {@link DATALAKE_QUERY} key does gain this one (it has to, to reach the read-gated routes its
   * own retrieval tools call back into).
   */
  DATALAKE_READ = 'datalake:read',
  /**
   * Change what is IN a lake or how it behaves: create/update/archive a lake,
   * attach, detach, retag, or purge its files, run converge/rechunk/research,
   * and manage upload batches. Deliberately does NOT carry
   * {@link DATALAKE_SHARE}: adding files to a lake is a different privilege
   * from handing the lake to someone else.
   */
  DATALAKE_WRITE = 'datalake:write',
  /**
   * Change WHO can reach a lake: its visibility and its ownership (and the
   * grant/revoke door). Never implied by {@link DATALAKE_WRITE} - re-sharing a
   * lake widens the blast radius of every document already in it, which is not
   * what a key minted to keep a lake's files current asked for.
   */
  DATALAKE_SHARE = 'datalake:share',
  /**
   * Run a retrieval query that spends LLM/search budget against a lake: semantic search and the
   * RLM answer endpoint. Deliberately NOT suffixed `:read` - {@link DATALAKE_READ} feeds the
   * New-Key modal's "Read-only" preset (`s.value.endsWith(':read')`), and a key an operator mints
   * expecting that preset to be free must not auto-join a scope that commissions billable work.
   * Mirrors {@link BOB_RUN}'s split from {@link BOB_READ}. Never implied by
   * {@link DATALAKE_READ} or {@link DATALAKE_WRITE} - spend on a lake is opt-in on its own. The
   * implication runs the other way for gating purposes: a key holding only this scope also passes
   * {@link DATALAKE_READ}'s gate, because the RLM answer endpoint's in-REPL tools call back into
   * read-gated routes (e.g. GET /api/data-lakes/articles) with the caller's own credential.
   */
  DATALAKE_QUERY = 'datalake:query',
  /**
   * Read the Overwatch analytics surface - the cross-product overview, product
   * inventory and config, first-party metrics, product-stat history, funnel,
   * and pipeline freshness. Exists so an agent can be handed a credential that
   * can only *look*: it is deliberately NOT the read half of
   * {@link OVERWATCH_INGEST_WRITE}, which is a per-product ingest credential
   * bound to one `productId` and able to write that product's numbers. Handing
   * an explorer the ingest key would let it fabricate the very stats it reports
   * on, so the two are separate scopes rather than a read/write pair.
   *
   * Like every scope, it authorizes but never entitles - the Overwatch access
   * check (`requestHasOverwatchAccess`: admin OR developer OR `overwatch:pro`)
   * still runs against the key's owner and can refuse on its own. A key minted
   * with this scope by a user who does not hold Overwatch access opens nothing.
   * That check and the routes it guards live in the Overwatch overlay package;
   * neither has an implementation in this repository, so nothing here verifies
   * the claim - it is a property of the consumer, recorded for the reader.
   */
  OVERWATCH_READ = 'overwatch:read',
  /**
   * CI-to-server ingest of Playwright runs for the admin /status page
   * (`POST /api/qa/uploads`, `POST /api/qa/runs`). Admin-provisioned only,
   * and confined like {@link OVERWATCH_INGEST_WRITE}: a leaked CI key reaches the
   * two ingest routes and nothing else. The routes also require the key's owner
   * to carry the `qa-ingest` user tag (QA_INGEST_USER_TAG in schemas/qa.ts).
   */
  QA_INGEST = 'qa:ingest',
  /**
   * List and download the Claude Code plugin feed of an org's approved Skill Market listings, and
   * browse listings and read one listing's detail (`/api/v1/skills/market/*`). Confined: the key ends
   * up in plaintext in `~/.claude/settings.json`, so it reaches only those read-only routes, each of
   * which serves just what the key's owner can already see. Minted from the Skill Market's "Use in
   * Claude Code" dialog.
   * Not bound to an org: membership is re-checked on every request (`audienceIdsFor` in
   * packages/server-utils/src/skillMarket/market.ts), so a member who leaves or is removed loses that org's
   * feed and zips while the key stays valid for their other orgs.
   */
  SKILLS_READ = 'skills:read',
  /**
   * Author on the Skill Market from a script or the CLI (`/api/v1/skills/market/listings*`):
   * publish a listing, submit a new version, list your own listings, rescan, withdraw, browse, read
   * a listing, and import one into your library. Not confined: `b4m skills push --publish` upserts the
   * skill through `/api/skills`, which now requires skills:write, and a confined key would be refused
   * there. Kept out of the New-Key modal's Read & write preset despite its suffix, since publishing
   * is outward-facing (UserApiKeysTab.tsx).
   */
  SKILLS_WRITE = 'skills:write',
  /**
   * Review held Skill Market versions (`/api/v1/skills/market/review-queue`,
   * `/api/v1/skills/market/versions/{vid}/review`): list the pending queue, approve or reject. Org
   * admins only, since isAdmin is withheld under a key without `admin:*`: it reaches the Organization
   * listings of the orgs the key's owner administers, never Public or unlisted ones. Not confined.
   */
  SKILLS_REVIEW = 'skills:review',
  /**
   * Release-note automation: find a release note and set its video, and upload the What's New
   * media for it. Admin-provisioned and confined so the job needs no `admin:*`
   * key: it reaches only the routes that name it, and those still require a platform-admin owner.
   */
  RELEASE_NOTES_WRITE = 'release-notes:write',
  /**
   * Read the key owner's own Bob results: single-site reads, two-site comparisons and
   * re-checks, the recent-reports list, and how many runs are left. It starts nothing and
   * spends nothing, so the `:read` suffix that puts it in the New-Key modal's Read-only
   * preset is deliberate, and safe there because every read is scoped to the key's owner.
   * Split from {@link BOB_RUN} so an agent can be handed the read half alone.
   *
   * Like every scope, it authorizes but never entitles. The Bob routes, and the gate that
   * decides which of the two scopes each one accepts, live in the Bob overlay package and
   * have no implementation in this repository, so nothing here verifies either claim.
   */
  BOB_READ = 'bob:read',
  /**
   * Start a Bob site read, a two-site comparison or a re-check. This is the spend half of
   * the Bob pair: it spends the key owner's credits and publishes a report as them, so it
   * is never implied by {@link BOB_READ}, and it is deliberately unsuffixed so it stays out
   * of the Read-only and Read & write presets, as {@link DATALAKE_QUERY} does. Nor does
   * it imply {@link BOB_READ} at this repository's scope gate.
   *
   * Authorizes without entitling, like {@link BOB_READ}: the gate that enforces it lives in
   * the Bob overlay package, with no implementation here.
   */
  BOB_RUN = 'bob:run',
  /**
   * Post a message, or a reply in a thread, to a Slack channel through the Bike4Mind bot
   * (`POST /api/v1/slack/messages`). The caller never holds a Slack token. The scope alone opens
   * nothing: the channel must sit in a Slack workspace connected to an organization the key's owner
   * belongs to, and an org owner must have enabled that channel for API posting (`apiPostEnabled` on
   * its SlackChannelConfig, optionally narrowed to listed key ids). Confined, so a posting key reaches
   * nothing else; an org owner mints one from the organization's Slack integration settings. Public in
   * the API reference, like {@link SKILLS_READ}, because customers mint it.
   */
  SLACK_POST = 'slack:post',
  /**
   * Manage the key owner's own API keys (`/api/user-api-keys/*`): list, create, edit, rotate and
   * revoke them, and raise a key's rate limit. Rotating a key's callback signing secret
   * (`/api/user-api-keys/[id]/callback-secret`) is not covered: that route requires `ai:generate`.
   * A key minted or rotated through this scope can carry only scopes the calling key already holds
   * (the no-escalation rule in createUserApiKey and rotateUserApiKey). Unsuffixed and left out of
   * every New-Key preset, Full access included: a key that can mint keys outlives its own
   * revocation, so it is granted only by ticking it.
   */
  API_KEYS_MANAGE = 'api-keys:manage',
  /**
   * Lets the key send `end_user_id` on `POST /api/ai/v1/completions` and `POST /api/ai/tts`, so a
   * product serving many end users through one key reaches the model provider as one identifier per
   * end user rather than one for the whole account (toPlatformEndUserProviderId in
   * @bike4mind/llm-adapters). Admin-provisioned only: it changes how the provider attributes the
   * key's traffic, so the owner cannot tick it. It authorizes no route by itself, and the key still
   * needs `ai:chat`/`ai:generate`.
   */
  AI_END_USER_ID = 'ai:end-user-id',
  /**
   * Publish, republish and unpublish the key owner's own artifacts as web pages
   * (`/api/v1/artifacts/{id}/publish`, `/republish`). Publishing creates a public URL, so it is
   * unsuffixed to stay out of the Read-only and Read & write presets; only Full access or ticking it
   * grants it. Holding it does not let the key read artifacts; that stays `notebooks:read`. Not confined.
   */
  ARTIFACTS_PUBLISH = 'artifacts:publish',
  /**
   * List, read, and call the key owner's own live functions (`/api/v1/functions/*`). Confined, so the key
   * holds no other scope but `functions:author` and reaches no other route; that one scope also opens the list and
   * the read. Calls are refused unless callable functions are on for the owner.
   */
  FUNCTIONS_INVOKE = 'functions:invoke',
  /**
   * Write, test, pin data to, promote, share, and delete the key owner's own functions over `/api/v1/functions`
   * (functionsAuthoring.contract.ts). Calls nothing: calling stays `functions:invoke`. Confined, like it, and the
   * two may share a key ({@link CONFINED_API_KEY_SCOPE_FAMILIES}).
   */
  FUNCTIONS_AUTHOR = 'functions:author',
}

/**
 * A scope value as stored on a key: a built-in {@link ApiKeyScope} or one an overlay contributes at
 * build time. Whether a value is known is decided by the app's merged catalog, not by this type.
 */
export type ApiKeyScopeValue = ApiKeyScope | (string & {});

// Matches the codegen's API_KEY_SCOPE_VALUE_RE (apps/client/scripts/generate-premium-glue.mjs); only a
// built-in scope may carry the `*` action.
const API_KEY_SCOPE_VALUE_RE = /^[a-z0-9][a-z0-9-]*:[a-z0-9-]+$/;
export const API_KEY_SCOPE_VALUE_MAX_LENGTH = 100;
const BUILT_IN_API_KEY_SCOPES: ReadonlySet<string> = new Set(Object.values(ApiKeyScope));

/** True for a built-in {@link ApiKeyScope} value. */
export const isBuiltInApiKeyScope = (value: unknown): value is ApiKeyScope =>
  typeof value === 'string' && BUILT_IN_API_KEY_SCOPES.has(value);

/**
 * Shape check only (`<resource>:<action>`, lowercase): any built-in scope, or a value an overlay
 * could contribute. For storage, where the contributed catalog may not be loaded; it says nothing
 * about whether the value is offered or authorizes anything.
 */
export const isWellFormedApiKeyScope = (value: unknown): value is ApiKeyScopeValue =>
  isBuiltInApiKeyScope(value) ||
  (typeof value === 'string' && value.length <= API_KEY_SCOPE_VALUE_MAX_LENGTH && API_KEY_SCOPE_VALUE_RE.test(value));

/**
 * Scopes bound to a single dedicated flow: bridge pairing, the embed widget,
 * Overwatch ingest, QA run ingest, release-note automation, email campaigns, skill reads, Slack posting, function calls. A key carrying ANY of these is *confined* and
 * both ends of the system say the same thing about it in the same words:
 *  - at mint (createUserApiKey): a confined scope must be the key's only scope, so
 *    a confined key is never persisted alongside reach it would then lose;
 *  - at runtime (apiKeyScopeGate `isConfinedKey`/`decideScopeGate`): it authorizes
 *    only routes that explicitly name one of these, never the scope-less default.
 *
 * `admin:*` is deliberately absent - it is broad by design.
 */
export const CONFINED_API_KEY_SCOPES: readonly ApiKeyScope[] = [
  ApiKeyScope.CC_BRIDGE,
  ApiKeyScope.EMBED_CHAT,
  ApiKeyScope.OVERWATCH_INGEST_WRITE,
  ApiKeyScope.QA_INGEST,
  ApiKeyScope.SKILLS_READ,
  ApiKeyScope.RELEASE_NOTES_WRITE,
  ApiKeyScope.REWARDS_GRANT,
  ApiKeyScope.EMAIL_CAMPAIGNS_WRITE,
  ApiKeyScope.SLACK_POST,
  ApiKeyScope.FUNCTIONS_INVOKE,
  ApiKeyScope.FUNCTIONS_AUTHOR,
];

/**
 * Confined scopes that may share one key, because their routes are one flow. Any other confined scope stays the
 * key's only scope. The runtime gate needs no change: each route still names the one scope it accepts.
 */
export const CONFINED_API_KEY_SCOPE_FAMILIES: readonly (readonly ApiKeyScope[])[] = [
  [ApiKeyScope.FUNCTIONS_INVOKE, ApiKeyScope.FUNCTIONS_AUTHOR],
];

/**
 * Confined scopes an OAuth exchange key may hold beside its other scopes. The runtime gate confines every exchange
 * key whatever it holds (`decideScopeGate`'s `explicitScopeOnly`), so these add only the routes that name them.
 */
export const EXCHANGE_KEY_COMBINABLE_CONFINED_SCOPES: readonly ApiKeyScope[] = [
  ApiKeyScope.FUNCTIONS_INVOKE,
  ApiKeyScope.FUNCTIONS_AUTHOR,
];

/**
 * Scopes an MCP key (`explicitScopeOnly`) may hold: an allowlist, so a scope added later is refused until it is
 * added here on purpose. Includes the confined `functions:*` scopes, which an MCP key may hold beside the
 * ordinary ones, and {@link MCP_OPT_IN_API_KEY_SCOPES}.
 */
export const MCP_API_KEY_SCOPES: readonly ApiKeyScope[] = [
  ApiKeyScope.ME_READ,
  ApiKeyScope.READ_NOTEBOOKS,
  ApiKeyScope.READ_FILES,
  ApiKeyScope.DATALAKE_READ,
  ApiKeyScope.DATALAKE_QUERY,
  ApiKeyScope.ARTIFACTS_PUBLISH,
  ApiKeyScope.FUNCTIONS_INVOKE,
  ApiKeyScope.FUNCTIONS_AUTHOR,
  ApiKeyScope.AI_CHAT,
  ApiKeyScope.AI_GENERATE,
  ApiKeyScope.SKILLS_WRITE,
  ApiKeyScope.WRITE_NOTEBOOKS,
  ApiKeyScope.WRITE_FILES,
  ApiKeyScope.READ_PROJECTS,
  ApiKeyScope.WRITE_PROJECTS,
  ApiKeyScope.DATALAKE_WRITE,
  ApiKeyScope.READ_AGENTS,
  ApiKeyScope.BOB_READ,
  ApiKeyScope.BOB_RUN,
];

/**
 * MCP scopes the mint form leaves unchecked, and a connector grant leaves out, until the minter opts in: `ai:*`
 * spends credits, `skills:write` submits Skill Market versions that other people see, and the rest serve the MCP
 * server's opt-in toolsets (b4m-core/mcp-server/src/toolsets.ts), which change or reveal more of the account.
 */
export const MCP_OPT_IN_API_KEY_SCOPES: readonly ApiKeyScope[] = [
  ApiKeyScope.AI_CHAT,
  ApiKeyScope.AI_GENERATE,
  ApiKeyScope.SKILLS_WRITE,
  ApiKeyScope.WRITE_NOTEBOOKS,
  ApiKeyScope.WRITE_FILES,
  ApiKeyScope.READ_PROJECTS,
  ApiKeyScope.WRITE_PROJECTS,
  ApiKeyScope.DATALAKE_WRITE,
  ApiKeyScope.READ_AGENTS,
  ApiKeyScope.BOB_READ,
  ApiKeyScope.BOB_RUN,
];

/**
 * Confined scope families the hosted MCP endpoint admits beside the MCP keys, on a key holding nothing outside one
 * family. Separate from {@link MCP_API_KEY_SCOPES}, which also decides what an MCP key or a connector may hold.
 */
export const MCP_ROUTE_CONFINED_SCOPE_FAMILIES: readonly (readonly ApiKeyScope[])[] = [
  [ApiKeyScope.EMAIL_CAMPAIGNS_WRITE],
];

/** True when `scopes` is non-empty and lies wholly inside one of {@link MCP_ROUTE_CONFINED_SCOPE_FAMILIES}. */
export const isMcpRouteConfinedScopeSet = (scopes: readonly string[]): boolean =>
  scopes.length > 0 &&
  MCP_ROUTE_CONFINED_SCOPE_FAMILIES.some(family => scopes.every(s => (family as readonly string[]).includes(s)));

/** Scopes an MCP key must never hold. Documents intent and is asserted disjoint from {@link MCP_API_KEY_SCOPES}. */
export const MCP_FORBIDDEN_API_KEY_SCOPES: readonly ApiKeyScope[] = [
  ApiKeyScope.ADMIN,
  ApiKeyScope.API_KEYS_MANAGE,
  ApiKeyScope.PERSONAS_MINT,
  ApiKeyScope.DATALAKE_SHARE,
];

/**
 * Scopes that spend no credits, so an owner without paid standing may hold them on an MCP key under the paid-only
 * `apiKeyAccess` switch (apiKeyAccessGate.ts `resolveApiKeyAccessTier`). An allowlist: a scope added later needs paid
 * standing until it is listed here on purpose.
 */
export const NON_SPENDING_API_KEY_SCOPES: readonly ApiKeyScope[] = [
  ApiKeyScope.ME_READ,
  ApiKeyScope.READ_NOTEBOOKS,
  ApiKeyScope.READ_FILES,
  ApiKeyScope.READ_PROJECTS,
  ApiKeyScope.DATALAKE_READ,
  ApiKeyScope.ARTIFACTS_PUBLISH,
];

export const isNonSpendingApiKeyScope = (scope: string): boolean =>
  (NON_SPENDING_API_KEY_SCOPES as readonly string[]).includes(scope);

/** Default lifetime of an MCP key when the minter sets no expiry. */
export const MCP_API_KEY_DEFAULT_TTL_DAYS = 180;

/** Widest audience an MCP key may publish or share to. Set by a human at mint and never changed by a key. */
export const API_KEY_EXPOSURE_CEILINGS = ['private', 'organization', 'public'] as const;
export type ApiKeyExposureCeiling = (typeof API_KEY_EXPOSURE_CEILINGS)[number];

/**
 * The mint half of confinement: a key holding a confined scope holds nothing else, or only scopes of that one
 * {@link CONFINED_API_KEY_SCOPE_FAMILIES} entry. An exchange key or an `explicitScopeOnly` (MCP) key may also hold
 * {@link EXCHANGE_KEY_COMBINABLE_CONFINED_SCOPES} beside unconfined scopes.
 */
export function isMintableConfinedScopeSet(
  scopes: readonly string[],
  options: { exchangeKey?: boolean; explicitScopeOnly?: boolean } = {}
): boolean {
  const isConfined = (scope: string) => (CONFINED_API_KEY_SCOPES as readonly string[]).includes(scope);
  if (options.exchangeKey || options.explicitScopeOnly) {
    const rest = scopes.filter(
      scope => !(EXCHANGE_KEY_COMBINABLE_CONFINED_SCOPES as readonly string[]).includes(scope)
    );
    if (rest.length < scopes.length) return !rest.some(isConfined);
  }
  const confined = scopes.some(isConfined);
  if (!confined || scopes.length <= 1) return true;
  return CONFINED_API_KEY_SCOPE_FAMILIES.some(family =>
    scopes.every(scope => (family as readonly string[]).includes(scope))
  );
}

/** Confined scopes customers mint themselves, so the public API reference documents them. */
const CUSTOMER_MINTED_CONFINED_SCOPES: readonly ApiKeyScope[] = [
  ApiKeyScope.SKILLS_READ,
  ApiKeyScope.SLACK_POST,
  ApiKeyScope.FUNCTIONS_INVOKE,
  ApiKeyScope.FUNCTIONS_AUTHOR,
];

/**
 * Built-in scopes left out of the public API reference. An explicit list, not a rule: `admin:*`, the
 * confined integration scopes except the customer-minted `skills:read`, `slack:post`,
 * `functions:invoke` and `functions:author`. Documentation only - it never affects which scopes a
 * key may hold or what the runtime accepts.
 */
export const UNDOCUMENTED_API_KEY_SCOPES: readonly ApiKeyScope[] = [
  ApiKeyScope.ADMIN,
  ...CONFINED_API_KEY_SCOPES.filter(scope => !CUSTOMER_MINTED_CONFINED_SCOPES.includes(scope)),
];

/**
 * Built-in scopes published in the public OpenAPI spec: every {@link ApiKeyScope} not in
 * {@link UNDOCUMENTED_API_KEY_SCOPES}. Built-in scopes only: scopes an overlay contributes are not listed.
 */
export const PUBLIC_DOC_API_KEY_SCOPES: readonly ApiKeyScope[] = Object.values(ApiKeyScope).filter(
  scope => !UNDOCUMENTED_API_KEY_SCOPES.includes(scope)
);

export enum ApiKeyStatus {
  ACTIVE = 'active',
  DISABLED = 'disabled',
  EXPIRED = 'expired',
  RATE_LIMITED = 'rate_limited',
}

export interface IUserApiKeyUsage {
  totalRequests: number;
  totalTokens?: number;
  lastRequest?: Date;
  requestsToday: number;
  requestsThisMinute: number;
  /**
   * Cumulative settled spend in credits, accumulated atomically per completion -
   * the counter that `spendCap` (IUserApiKey) is enforced against. Written only
   * via IUserApiKeyRepository.incrementSpend, never via updateUsage.
   */
  totalSpendCredits?: number;
  /** This month's settled spend, the counter `monthlySpendCap` is enforced against. Written with totalSpendCredits. */
  monthSpend?: MonthlySpendMeter;
}

export interface IUserApiKeyBaseline {
  // Average requests per hour (calculated from last 30 days)
  avgRequestsPerHour: number;
  // Average requests per day
  avgRequestsPerDay: number;
  // Common IP addresses (top 5 most frequent)
  commonIPs: string[];
  // Common endpoints (top 10 most frequent)
  commonEndpoints: string[];
  // Average response time in milliseconds
  avgResponseTime: number;
  // Peak usage hours (hours of day with most requests, 0-23)
  peakHours: number[];
  // Last calculated timestamp
  lastCalculatedAt: Date;
}

/** Whether a key owner held paid standing when an exchange key was minted. */
export const PAYER_STANDINGS = ['paid', 'unpaid'] as const;
export type PayerStanding = (typeof PAYER_STANDINGS)[number];

export interface IUserApiKeyMetadata {
  clientIP?: string;
  userAgent?: string;
  createdFrom: 'dashboard' | 'cli' | 'api' | 'bridge' | 'overwatch-admin' | 'oauth-exchange';
  /** Admin userId who minted this key. Set on insert only; service layer must reject updates. */
  createdByUserId?: string;
  /**
   * OAuth client that minted this key via the federated AI-token exchange
   * (`createdFrom === 'oauth-exchange'`). Tags the key to a (user, client) pair
   * so the exchange endpoint can find and revoke the prior key before minting a
   * fresh one - keeping at most one active exchange key per pair. NOT `productId`:
   * productId carries a global per-product active-key cap that would reject mints
   * once a client had >20 concurrent federated users.
   */
  oauthClientId?: string;
  /** Owner's paid standing at mint, exchange keys only. Absent when the standing read failed. */
  payerStanding?: PayerStanding;
  baseline?: IUserApiKeyBaseline;
}

/** True for a key minted by the federated AI-token exchange. The one definition of that marker. */
export const isExchangeKeyMetadata = (
  metadata: IUserApiKeyMetadata | undefined
): metadata is IUserApiKeyMetadata & { createdFrom: 'oauth-exchange' } => metadata?.createdFrom === 'oauth-exchange';

/**
 * One unit of an org-owned key's reach, read-only. Resolved on every request
 * (apps/client/server/organizations/orgApiKeyReach.ts), so it never outlives the share it rides on:
 * - `organization`: everything shared with any of the org's groups, plus the org's data lakes.
 * - `group`: everything shared with that one org group.
 * Never a member's personal content: a share to an individual member (`users[]`) is not reached.
 */
export type OrgApiKeyGrant =
  | { resourceType: 'organization'; resourceId: string; permission: 'read' }
  | { resourceType: 'group'; resourceId: string; permission: 'read' };

/**
 * An org-owned key as the org management surface shows it (pages/api/organizations/[id]/api-keys).
 * A projection, never the stored document: no secret material and no minter location metadata.
 */
export interface IOrgApiKeyView {
  id: string;
  name: string;
  keyPrefix: string;
  scopes: ApiKeyScopeValue[];
  grants: OrgApiKeyGrant[];
  status: ApiKeyStatus;
  createdAt?: Date;
  expiresAt?: Date;
  lastUsedAt?: Date;
  /** Lifetime settled spend (`usage.totalSpendCredits`); the key keeps no per-period counter. */
  creditsUsed: number;
  /** The member who created the key; `name` is null when that account no longer exists. */
  createdBy: { id: string; name: string | null } | null;
}

/**
 * A member's own key billed to the org, as the org's owner and managers see it
 * (pages/api/organizations/[id]/api-keys/members). Same projection rules as IOrgApiKeyView.
 */
export interface IOrgMemberApiKeyView {
  id: string;
  name: string;
  keyPrefix: string;
  scopes: ApiKeyScopeValue[];
  status: ApiKeyStatus;
  createdAt?: Date;
  expiresAt?: Date;
  lastUsedAt?: Date;
  revokedAt?: Date;
  creditsUsed: number;
  /** The member holding the key; `name` is null when that account no longer exists. */
  createdBy: { id: string; name: string | null };
}

/** POST /api/organizations/[id]/api-keys and its rotate: the view plus the secret, shown once. */
export interface IOrgApiKeySecretResponse {
  apiKey: IOrgApiKeyView;
  key: string;
}

export interface IUserApiKeyRateLimit {
  requestsPerMinute: number;
  requestsPerDay: number;
}

export const API_KEY_RATE_LIMIT_MAX_PER_MINUTE = 10_000;
export const API_KEY_RATE_LIMIT_MAX_PER_DAY = 1_000_000;

/**
 * Ceilings a key gets when minted without explicit ones. Lives here rather than
 * in services so the public OpenAPI overview (openapi/document.ts) can quote the
 * real numbers; userApiKeyService/rateLimit.ts re-exports it for the enforcer.
 */
export const API_KEY_RATE_LIMIT_DEFAULTS: Readonly<IUserApiKeyRateLimit> = Object.freeze({
  requestsPerMinute: 60,
  requestsPerDay: 1000,
});

/** Ceilings an MCP key (`explicitScopeOnly`) gets when minted without explicit ones: one per tools/call. */
export const MCP_API_KEY_RATE_LIMIT_DEFAULTS: Readonly<IUserApiKeyRateLimit> = Object.freeze({
  requestsPerMinute: 240,
  requestsPerDay: 5000,
});

/**
 * White-label config for an embed key (epic #41), rendered by the widget serve
 * route. Writes are validated by EmbedBrandingSchema (schemas/embedKey.ts);
 * `hideBranding` is honored only when the key owner's plan carries the
 * whitelabel entitlement - the serve route re-checks on every request.
 */
export interface IEmbedBranding {
  primaryColor?: string;
  logoUrl?: string;
  displayName?: string;
  hideBranding?: boolean;
}

/**
 * The stored secret a validation matched the raw key against. Rotation always writes a new digest
 * and drops any bcrypt hash, so conditioning a write on this value makes it miss after a rotation.
 */
export type ApiKeyStoredSecret = { keyDigest: string } | { keyHash: string };

/**
 * The only prompt moderation categories a key can be excepted from: the violence labels of the
 * OpenAI check and the matching content filter of the Bedrock one. Matched exactly. Every other
 * label, including any a provider adds later, always blocks; widening this list is a code change.
 */
export const MODERATION_EXCEPTION_CATEGORIES = ['violence', 'violence/graphic', 'VIOLENCE'] as const;
export type ModerationExceptionCategory = (typeof MODERATION_EXCEPTION_CATEGORIES)[number];

/** An admin-set prompt moderation exception on one key; see IUserApiKey.moderationException. */
export interface IUserApiKeyModerationException {
  categories: ModerationExceptionCategory[];
  reason: string;
  /** The admin who set it. */
  setBy: string;
  setAt: Date;
}

export interface IUserApiKey {
  id: string;
  userId: string;
  name: string; // Human-friendly name
  /**
   * Legacy bcrypt hash, present only on keys minted before `keyDigest` existed. New and
   * rotated keys never get one (rotation removes it), so a stored digest is the only
   * secret a current key has.
   */
  keyHash?: string;
  /**
   * Hex SHA-256 of the raw key: the validation path. Keys are 128-bit random
   * tokens, so an unkeyed digest is not brute-forceable and needs no server secret.
   * Absent on keys minted before it existed; validate falls back to bcrypt `keyHash`
   * and writes it back on first successful use. Never serialized (see toJSON).
   */
  keyDigest?: string;
  keyPrefix: string; // First 16 chars for lookup (e.g., "b4m_live_xxxxxxx")
  scopes: ApiKeyScopeValue[]; // Permissions array
  status: ApiKeyStatus;
  expiresAt?: Date; // Optional expiration
  lastUsedAt?: Date;
  /**
   * Revocation audit trail, all set together the first time a key is revoked and
   * never overwritten afterwards. `updatedAt` is not a substitute - any write to
   * the document bumps it.
   */
  revokedAt?: Date;
  /**
   * Acting user who revoked the key. Absent for system-initiated revocations
   * (rollbacks, bulk deactivation) that have no human actor. Distinct from
   * `userId` (the minter) when an org admin revokes a key billed to an org they
   * administer but did not mint.
   */
  revokedBy?: string;
  /** Why the key was revoked, when the caller supplied a reason. */
  revokedReason?: string;
  /** The admin users-list bulk batch that revoked the key; only that batch's undo may restore it. */
  revokedBatchId?: string;
  /**
   * HMAC key that signs this key's generation completion callbacks, encrypted at rest and
   * `select: false`, so it is absent from every read except findCallbackSigningSecret. The
   * plaintext is returned once, when it is minted.
   */
  callbackSigningSecret?: string;
  /** When the current signing secret was minted; absent = the key has none yet. */
  callbackSigningSecretCreatedAt?: Date;
  rateLimit: IUserApiKeyRateLimit;
  usage: IUserApiKeyUsage;
  metadata: IUserApiKeyMetadata;
  /** Overwatch product this key is bound to. Required when scopes includes OVERWATCH_INGEST_WRITE. */
  productId?: string;
  /** Human-readable product name, stored for display in admin UI. */
  productName?: string;
  /**
   * Billing target for this key's usage. Absent/`User` = personal key billed to
   * `userId`. `Organization` = the key's AI usage debits `organizationId`'s
   * shared credit pool instead of the minting user; the minter stays in `userId`
   * for attribution + management. Invariant: `Organization` iff `organizationId`
   * is set. Only `User` and `Organization` are valid here (never `Agent`). An
   * `embed:chat` key must be `Organization`-billed - enforced at mint and at
   * serve/session (assertEmbedCredential).
   */
  billingOwnerType?: ApiKeyBillingOwnerType;
  /** Organization whose credit pool this key bills. Set iff billingOwnerType is Organization. */
  organizationId?: string;
  /** Agent this embed key is bound to. Required when scopes includes EMBED_CHAT. */
  agentId?: string;
  /** https origin allow-list for an embed key (normalized, deduped, capped at EMBED_ORIGINS_MAX). */
  allowedOrigins?: string[];
  /**
   * OAuth client ids allowed to mint identified (user-pays) sessions on this embed key.
   * Absent or empty = anonymous only. The opt-in binds a federated client to this key's
   * tenant; without it any federated client could pair its users with any public key.
   */
  identifiedClientIds?: string[];
  /**
   * Signed-in only: refuse anonymous (owner-paid) embed sessions and chats, so every turn is
   * an identified one paid by the signed-in user. Absent or false = anonymous allowed.
   */
  identifiedOnly?: boolean;
  /**
   * Custom MCP connection ids (at most 3, all owned by the key's user) the embed bubble may read
   * from. Only reviewed, read-only, never-ask tools are offered; see server/embed/embedDataSources.ts.
   */
  dataSources?: string[];
  /**
   * Lake ids this key is bound to for the manage-but-not-member session admission (see
   * `preauthorizedLakeIds` on the session, and its containment check at
   * pages/api/v1/sessions/index.ts). Admin-minted only; a key's presence in this list is not itself
   * authority to admit a lake - the caller must still pass the live canManageLake check on every
   * request, this only narrows which lakes that authority may be exercised for.
   */
  preauthorizedLakeIds?: string[];
  /**
   * Present only on an org-owned key: one held by the organization's service account rather than a
   * member, so it outlives whoever created it. Records that creator for audit. Deliberately not
   * `metadata.createdByUserId`, which marks a platform-admin-provisioned key and bypasses the paid
   * access gate. Rotation never re-owns an org-owned key to the rotating admin.
   *
   * `grants` is the key's reach into content shared with the org (see {@link OrgApiKeyGrant}).
   * Absent or empty = default deny: the key reaches only what the service account itself created.
   */
  orgOwned?: { createdByUserId: string; grants?: OrgApiKeyGrant[] };
  /**
   * An MCP key: admitted only on routes that name a scope it holds, never on a route that declares none, whatever
   * scopes it holds. Chosen at mint (never inferred from the scope set) and not updatable.
   */
  explicitScopeOnly?: boolean;
  /** When the expiry reminder for this key was claimed; set once so a re-run never emails twice. */
  expiryReminderSentAt?: Date;
  /** Widest audience an `explicitScopeOnly` key may publish or share to. Set at mint by a session caller, never updatable. */
  exposureCeiling?: ApiKeyExposureCeiling;
  /** Optional white-label config for an embed key (see {@link IEmbedBranding}). */
  branding?: IEmbedBranding;
  /**
   * Lifetime spend ceiling for an embed key, in whole credits. Absent = uncapped.
   * A present 0 is a real cap (blocks all spend), so enforcement guards with
   * `spendCap !== undefined`, never a truthy check.
   */
  spendCap?: number;
  /**
   * Monthly spend ceiling for an MCP key, in whole credits, set by the key's owner. Absent = uncapped.
   * Enforced before work starts at every site that settles credits for the key (billing/keyMonthlySpendCap.ts).
   */
  monthlySpendCap?: number;
  /**
   * Lets a turn sent with this key continue when prompt moderation flags it for nothing but the
   * listed categories. Admin-set only, `select: false`, and absent from every read except
   * findModerationException. Enforced in ChatCompletionProcess via moderationException.ts.
   */
  moderationException?: IUserApiKeyModerationException;
  /**
   * Whether this embed key's billing OWNER holds the white-label entitlement.
   * Computed server-side on GET /api/user-api-keys only (never persisted) so the
   * Configure UI can gate the hide-branding toggle on the owner's plan rather
   * than the viewer's - matching the owner-scoped serve/write rule. Boolean only:
   * the owner's tags or the reason are never sent to the client.
   */
  ownerHasWhitelabel?: boolean;
}

/**
 * The billing owner an API key can settle usage to. A subset of
 * {@link CreditHolderType} - keys bill a person or an org, never an agent.
 */
export type ApiKeyBillingOwnerType = CreditHolderType.User | CreditHolderType.Organization;

export interface IUserApiKeyDocument extends IUserApiKey, IMongoDocument {}

/**
 * Which per-user active-key cap a key counts against. Federated-exchange keys
 * (`createdFrom === 'oauth-exchange'`) are short-lived, at most one per (user, client),
 * and minted by a relying party rather than the user, so they get their own pool
 * instead of eating the user's dashboard/admin key slots. `personal` is the user-billed subset
 * of `standard`, which the API key trust gate caps for untrusted owners (org-billed keys are not
 * limited by trust). Caps live in b4m-core/services/src/userApiKeyService/create.ts.
 */
export type ApiKeyCapPool = 'standard' | 'personal' | 'oauth-exchange';

/**
 * A key as the owner list (GET /api/user-api-keys) returns it, with its legacy status
 * computed server-side by `getApiKeyLegacyStatus`.
 */
export type IUserApiKeyListItem = IUserApiKeyDocument & {
  /** Rides the legacy window: routes that grandfather legacy keys admit it without their scopes. */
  legacy: boolean;
  /** When legacy access ends; `null` when the key is not legacy or no end date is set yet. */
  legacyEndsAt: Date | null;
};

/** Filter for {@link IUserApiKeyRepository.findLegacyCandidatesPage}. */
export type LegacyApiKeyCandidateQuery = {
  /** Keys created before this; `null` matches any creation date (no legacy cutoff set yet). */
  createdBefore: Date | null;
  /** Keys last used at or after this. */
  usedSince: Date;
  /** Keys holding any of these scopes are left out (confined keys are never legacy). */
  excludeScopes: readonly string[];
  skip: number;
  limit: number;
};

export type LegacyApiKeyCandidatePage = {
  keys: IUserApiKeyDocument[];
  /** Matching keys across every page. */
  total: number;
  /** Distinct owners of the matching keys across every page. */
  ownerCount: number;
};

export type UserApiKeySpendState = Pick<IUserApiKey, 'userId' | 'name' | 'monthlySpendCap'> & {
  monthSpend?: MonthlySpendMeter;
  /** Set on an OAuth exchange key: its spend also counts against the (user, client) grant. */
  oauthClientId?: string;
};

export interface IUserApiKeyRepository extends IBaseRepository<IUserApiKeyDocument> {
  /**
   * Active, unexpired, non-exchange keys that may still ride the legacy window, most recently
   * used first. A query primitive only: the legacy rule itself is `getApiKeyLegacyStatus` in
   * server-utils, which callers apply to every row.
   */
  findLegacyCandidatesPage: (query: LegacyApiKeyCandidateQuery) => Promise<LegacyApiKeyCandidatePage>;
  findByKeyPrefix: (keyPrefix: string) => Promise<IUserApiKeyDocument | null>;
  findByUserId: (userId: string) => Promise<IUserApiKeyDocument[]>;
  findByUserIdAndId: (userId: string, id: string) => Promise<IUserApiKeyDocument | null>;
  /** When the user's first key was created, deleted and revoked keys included; null when none. */
  findFirstCreatedAtByUserId: (userId: string) => Promise<Date | null>;
  /** Keys each user has created, deleted and revoked keys included; users with none are absent. */
  countCreatedByUserIds: (userIds: string[]) => Promise<Record<string, number>>;
  updateUsage: (id: string, usage: Partial<IUserApiKeyUsage>) => Promise<void>;
  /**
   * Atomically adds settled credits to `usage.totalSpendCredits` and to the `usage.monthSpend` meter for
   * `period` (rolling it over when it holds an earlier month). No-op for non-finite or <= 0 amounts.
   */
  incrementSpend: (id: string, credits: number, period?: string) => Promise<void>;
  /** The fields a monthly cap pre-flight and the grant meter need; null when the key does not exist. */
  findSpendState: (id: string) => Promise<UserApiKeySpendState | null>;
  /** Sets the monthly ceiling; `null` clears it ($unset). */
  setMonthlySpendCap: (id: string, monthlySpendCap: number | null) => Promise<void>;
  /** Sets the spend ceiling; `null` clears it ($unset), so the key becomes uncapped. */
  setSpendCap: (id: string, spendCap: number | null) => Promise<void>;
  /** Sets the prompt moderation exception; `null` clears it ($unset). */
  setModerationException: (id: string, exception: IUserApiKeyModerationException | null) => Promise<void>;
  /** The key's exception with the fields that decide whether it applies; null when the key has none. */
  findModerationException: (id: string) => Promise<
    | (Pick<IUserApiKey, 'userId' | 'status' | 'expiresAt'> & {
        moderationException: IUserApiKeyModerationException;
      })
    | null
  >;
  /** Zeroes `usage.totalSpendCredits` - the top-up lever for an over-cap key. */
  resetSpend: (id: string) => Promise<void>;
  /** Replaces both request ceilings; the enforcer picks them up on the next request. */
  setRateLimit: (id: string, rateLimit: IUserApiKeyRateLimit) => Promise<void>;
  updateLastUsed: (id: string) => Promise<void>;
  /**
   * Stores the fast-path digest for a key validated via the legacy bcrypt hash. A no-op unless
   * `expectedKeyHash` is still the stored hash and no digest is set: a backfill that lands after a
   * rotation must not write the old key's digest over the new one.
   */
  setKeyDigest: (id: string, keyDigest: string, expectedKeyHash: string) => Promise<void>;
  /**
   * Upgrades a legacy short prefix to the current length. A no-op unless `matchedSecret` is still
   * stored, so a heal racing a rotation cannot repoint the doc at the rotated-away key.
   */
  healKeyPrefix: (id: string, keyPrefix: string, matchedSecret: ApiKeyStoredSecret) => Promise<void>;
  findActiveByKeyPrefix: (keyPrefix: string) => Promise<IUserApiKeyDocument | null>;
  /**
   * The DISABLED keys under a prefix, so a refused key can still be traced to a suspended owner and
   * answered with `account_suspended` instead of a bare 401. Optional for the same reason as
   * revokeIfNotDisabled.
   */
  findDisabledByKeyPrefix?: (keyPrefix: string) => Promise<IUserApiKeyDocument[]>;
  /** ACTIVE MCP keys whose `expiresAt` is after `now` and no later than `until` and that have no reminder claimed. */
  findExpiringExplicitScopeOnly: (now: Date, until: Date) => Promise<IUserApiKeyDocument[]>;
  /** Marks the expiry reminder claimed. True only for the one call that claimed it, so overlapping runs send once. */
  claimExpiryReminder: (
    id: string,
    claimedAt: Date,
    expectedExpiresAt: Date,
    expectedUserId: string
  ) => Promise<boolean>;
  /** Undoes a claim after a failed send, only if it is still the one stamped `claimedAt`, so the next run retries. */
  releaseExpiryReminder: (id: string, claimedAt: Date) => Promise<void>;
  /** ACTIVE MCP keys under a prefix whose `expiresAt` has passed, so an expired key can be told how to renew. */
  findExpiredExplicitScopeOnlyByKeyPrefix: (keyPrefix: string) => Promise<IUserApiKeyDocument[]>;
  deactivateAllByUserId: (userId: string) => Promise<void>;
  /**
   * Disables the key and stamps revokedAt/revokedBy/revokedReason, only if it is not already DISABLED.
   * Resolves true when this call revoked it.
   * Optional so adding it stays additive: an external implementer of this interface is not broken by the new member.
   */
  revokeIfNotDisabled?: (id: string, revokedBy: string, revokedReason?: string) => Promise<boolean>;
  /**
   * Disables every not-yet-DISABLED key of the user, stamping the revoke and `batchId`. Resolves the
   * flipped keys with their prior status.
   */
  revokeLiveByUserId: (
    userId: string,
    stamp: { revokedBy: string; revokedReason: string; batchId: string }
  ) => Promise<{ id: string; status: ApiKeyStatus }[]>;
  /**
   * Disables the user's not-yet-DISABLED keys that are billed to `organizationId`, stamping
   * revokedAt/revokedBy/revokedReason. Personal keys are untouched. Resolves the revoked ids.
   */
  revokeLiveOrgBilledByUserId: (
    userId: string,
    organizationId: string,
    stamp: { revokedBy: string; revokedReason: string }
  ) => Promise<string[]>;
  /**
   * Disables every not-yet-DISABLED exchange key minted for the OAuth client, stamping the revoke.
   * Resolves the count and ids of the keys it disabled. Also clears `revokedBatchId` on the client's
   * exchange keys already disabled by a bulk suspend, so that suspend's undo cannot restore them.
   */
  revokeLiveExchangeKeysByOAuthClientId: (
    oauthClientId: string,
    stamp: { revokedBy: string; revokedReason: string }
  ) => Promise<{ revokedCount: number; keyIds: string[] }>;
  findExpiredKeys: () => Promise<IUserApiKeyDocument[]>;
  /**
   * Counts the user's ACTIVE keys that have not expired - an expired key cannot authenticate and must not consume a cap slot.
   * `pool` selects which per-user cap the count feeds (see ApiKeyCapPool); defaults to 'standard'.
   */
  countActiveByUserId: (userId: string, pool?: ApiKeyCapPool) => Promise<number>;
  /**
   * Inserts the document, then recounts active keys for the same (userId, pool).
   * Returns the document when the count is within `cap`; otherwise hard-deletes its
   * own insert and returns 'at_cap'. Every caller that counts over the cap yields,
   * because `createdAt` is stamped client-side and so cannot rank concurrent inserts
   * that commit out of order. The cap is therefore never exceeded, at the cost that
   * simultaneous creates at `cap - 1` may all be rejected and have to be retried.
   */
  createIfUnderCap: (
    doc: Parameters<IUserApiKeyRepository['create']>[0],
    cap: number,
    pool: ApiKeyCapPool
  ) => Promise<IUserApiKeyDocument | 'at_cap'>;
  findByProductId: (productId: string) => Promise<IUserApiKeyDocument[]>;
  /** Counts keys with status ACTIVE or RATE_LIMITED for a product. */
  countActiveByProductId: (productId: string) => Promise<number>;
  /** All keys billed to an organization's credit pool (any status), newest first. */
  findByOrganizationId: (organizationId: string) => Promise<IUserApiKeyDocument[]>;
  /**
   * The key with this id iff it is org-billed to one of the given orgs (any
   * status); null for an empty set (fail-closed, no query). Positive org-admin
   * scope for the configure/rotate/revoke write paths - same billing predicate
   * findByOrganizationId applies to the LIST route, so an org admin can act on
   * any key billed to an org they administer, not just keys they minted.
   */
  findByOrganizationIdsAndId: (organizationIds: string[], id: string) => Promise<IUserApiKeyDocument | null>;
  /** Active keys bound to an agent (embed keys), newest first; uses the sparse
   *  { agentId, status } index. */
  findByAgentId: (agentId: string) => Promise<IUserApiKeyDocument[]>;
  /** Stores (encrypted) a freshly minted signing secret, replacing any previous one. */
  setCallbackSigningSecret: (id: string, secret: string, createdAt: Date) => Promise<void>;
  /** The decrypted signing secret plus the fields a delivery must re-check; null if the key is gone or has none. */
  findCallbackSigningSecret: (
    id: string
  ) => Promise<{ secret: string; userId: string; status: ApiKeyStatus; expiresAt?: Date } | null>;
}
