import { describe, it, expect } from 'vitest';
import {
  ApiKeyScope,
  CONFINED_API_KEY_SCOPES,
  EXCHANGE_KEY_COMBINABLE_CONFINED_SCOPES,
  PUBLIC_DOC_API_KEY_SCOPES,
  UNDOCUMENTED_API_KEY_SCOPES,
  isBuiltInApiKeyScope,
  isMintableConfinedScopeSet,
  isWellFormedApiKeyScope,
  MCP_API_KEY_SCOPES,
  MCP_FORBIDDEN_API_KEY_SCOPES,
  MCP_OPT_IN_API_KEY_SCOPES,
  MCP_ROUTE_CONFINED_SCOPE_FAMILIES,
  isMcpRouteConfinedScopeSet,
  NON_SPENDING_API_KEY_SCOPES,
  isNonSpendingApiKeyScope,
} from './UserApiKeyTypes';

/**
 * Exhaustiveness guard for CONFINED_API_KEY_SCOPES. The confined list is hand-maintained, so a
 * newly added dedicated-flow scope that nobody remembers to add here would silently keep the
 * broad-by-default behavior with no test failure to catch it. The two partitions below force
 * every scope to carry a deliberate confined / not-confined answer: add a member to ApiKeyScope
 * and this suite fails until it is classified here - a loud decision instead of a silent miss.
 */
const EXPECTED_CONFINED: ReadonlySet<ApiKeyScope> = new Set([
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
]);

const EXPECTED_NOT_CONFINED: ReadonlySet<ApiKeyScope> = new Set([
  ApiKeyScope.READ_NOTEBOOKS,
  ApiKeyScope.WRITE_NOTEBOOKS,
  ApiKeyScope.READ_FILES,
  ApiKeyScope.WRITE_FILES,
  ApiKeyScope.AI_GENERATE,
  ApiKeyScope.AI_DECIDE,
  ApiKeyScope.AI_CHAT,
  ApiKeyScope.READ_PROJECTS,
  ApiKeyScope.WRITE_PROJECTS,
  ApiKeyScope.READ_AGENTS,
  ApiKeyScope.WRITE_AGENTS,
  ApiKeyScope.ME_READ,
  ApiKeyScope.ADMIN,
  ApiKeyScope.MARKETING_REPORTS_READ,
  ApiKeyScope.MARKETING_REPORTS_WRITE,
  ApiKeyScope.HEARTH_READ,
  ApiKeyScope.HEARTH_WRITE,
  ApiKeyScope.DATALAKE_READ,
  ApiKeyScope.DATALAKE_WRITE,
  ApiKeyScope.DATALAKE_SHARE,
  ApiKeyScope.DATALAKE_QUERY,
  ApiKeyScope.OVERWATCH_READ,
  ApiKeyScope.BOB_READ,
  ApiKeyScope.BOB_RUN,
  ApiKeyScope.SKILLS_WRITE,
  ApiKeyScope.SKILLS_REVIEW,
  ApiKeyScope.PERSONAS_MINT,
  ApiKeyScope.API_KEYS_MANAGE,
  ApiKeyScope.AI_END_USER_ID,
  ApiKeyScope.ARTIFACTS_PUBLISH,
]);

describe('CONFINED_API_KEY_SCOPES', () => {
  it('classifies every ApiKeyScope as confined or not (no scope left undecided)', () => {
    for (const scope of Object.values(ApiKeyScope)) {
      const decided = EXPECTED_CONFINED.has(scope) || EXPECTED_NOT_CONFINED.has(scope);
      expect(decided, `ApiKeyScope "${scope}" has no confined/not-confined decision - classify it here`).toBe(true);
    }
  });

  it('keeps the two partitions disjoint (no scope is both confined and not)', () => {
    for (const scope of EXPECTED_CONFINED) {
      expect(EXPECTED_NOT_CONFINED.has(scope)).toBe(false);
    }
  });

  it('matches the exported CONFINED_API_KEY_SCOPES exactly', () => {
    expect([...CONFINED_API_KEY_SCOPES].sort()).toEqual([...EXPECTED_CONFINED].sort());
  });

  it('never confines admin:* (broad by design)', () => {
    expect(CONFINED_API_KEY_SCOPES).not.toContain(ApiKeyScope.ADMIN);
  });
});

describe('isMintableConfinedScopeSet', () => {
  const FUNCTIONS = [ApiKeyScope.FUNCTIONS_INVOKE, ApiKeyScope.FUNCTIONS_AUTHOR];

  it('keeps a functions scope alone with the other one on a key a person creates', () => {
    expect(isMintableConfinedScopeSet(FUNCTIONS)).toBe(true);
    expect(isMintableConfinedScopeSet([ApiKeyScope.FUNCTIONS_INVOKE, ApiKeyScope.AI_GENERATE])).toBe(false);
  });

  it('lets an exchange key hold the functions scopes beside unconfined ones, and no other confined scope', () => {
    expect(EXCHANGE_KEY_COMBINABLE_CONFINED_SCOPES).toEqual(FUNCTIONS);
    const exchangeKey = { exchangeKey: true };
    expect(isMintableConfinedScopeSet([ApiKeyScope.AI_GENERATE, ApiKeyScope.ME_READ, ...FUNCTIONS], exchangeKey)).toBe(
      true
    );
    expect(isMintableConfinedScopeSet([ApiKeyScope.FUNCTIONS_INVOKE], exchangeKey)).toBe(true);
    expect(isMintableConfinedScopeSet([ApiKeyScope.FUNCTIONS_INVOKE, ApiKeyScope.EMBED_CHAT], exchangeKey)).toBe(false);
    expect(isMintableConfinedScopeSet([ApiKeyScope.AI_GENERATE, ApiKeyScope.SLACK_POST], exchangeKey)).toBe(false);
  });
});

describe('API-key scope value predicates', () => {
  it('accepts every built-in scope as well formed and built in', () => {
    for (const scope of Object.values(ApiKeyScope)) {
      expect(isWellFormedApiKeyScope(scope), scope).toBe(true);
      expect(isBuiltInApiKeyScope(scope), scope).toBe(true);
    }
  });

  it('accepts a contributed shape as well formed but not built in', () => {
    expect(isWellFormedApiKeyScope('acme:read')).toBe(true);
    expect(isWellFormedApiKeyScope('acme-2:bulk-write')).toBe(true);
    expect(isBuiltInApiKeyScope('acme:read')).toBe(false);
  });

  it.each([
    [''],
    ['acme'],
    ['acme:'],
    [':read'],
    ['Acme:read'],
    ['acme:Read'],
    ['acme:read:extra'],
    ['acme:*'],
    ['-acme:read'],
    ['acme :read'],
    ['acme:read\n'],
    [`acme:${'r'.repeat(100)}`],
    [42],
    [null],
    [undefined],
  ])('rejects %j', value => {
    expect(isWellFormedApiKeyScope(value)).toBe(false);
    expect(isBuiltInApiKeyScope(value)).toBe(false);
  });
});

describe('public API reference scope classification', () => {
  const EXPECTED_UNDOCUMENTED: ReadonlySet<ApiKeyScope> = new Set([
    ApiKeyScope.ADMIN,
    ApiKeyScope.CC_BRIDGE,
    ApiKeyScope.EMBED_CHAT,
    ApiKeyScope.OVERWATCH_INGEST_WRITE,
    ApiKeyScope.QA_INGEST,
    ApiKeyScope.RELEASE_NOTES_WRITE,
    ApiKeyScope.REWARDS_GRANT,
    ApiKeyScope.EMAIL_CAMPAIGNS_WRITE,
  ]);

  const EXPECTED_PUBLIC: ReadonlySet<ApiKeyScope> = new Set([
    ApiKeyScope.READ_NOTEBOOKS,
    ApiKeyScope.WRITE_NOTEBOOKS,
    ApiKeyScope.READ_FILES,
    ApiKeyScope.WRITE_FILES,
    ApiKeyScope.AI_GENERATE,
    ApiKeyScope.AI_DECIDE,
    ApiKeyScope.AI_CHAT,
    ApiKeyScope.READ_PROJECTS,
    ApiKeyScope.WRITE_PROJECTS,
    ApiKeyScope.READ_AGENTS,
    ApiKeyScope.WRITE_AGENTS,
    ApiKeyScope.ME_READ,
    ApiKeyScope.MARKETING_REPORTS_READ,
    ApiKeyScope.MARKETING_REPORTS_WRITE,
    ApiKeyScope.HEARTH_READ,
    ApiKeyScope.HEARTH_WRITE,
    ApiKeyScope.DATALAKE_READ,
    ApiKeyScope.DATALAKE_WRITE,
    ApiKeyScope.DATALAKE_SHARE,
    ApiKeyScope.DATALAKE_QUERY,
    ApiKeyScope.OVERWATCH_READ,
    ApiKeyScope.BOB_READ,
    ApiKeyScope.BOB_RUN,
    ApiKeyScope.SKILLS_READ,
    ApiKeyScope.SKILLS_WRITE,
    ApiKeyScope.SKILLS_REVIEW,
    ApiKeyScope.SLACK_POST,
    ApiKeyScope.PERSONAS_MINT,
    ApiKeyScope.API_KEYS_MANAGE,
    ApiKeyScope.AI_END_USER_ID,
    ApiKeyScope.ARTIFACTS_PUBLISH,
    ApiKeyScope.FUNCTIONS_INVOKE,
    ApiKeyScope.FUNCTIONS_AUTHOR,
  ]);

  it('classifies every ApiKeyScope as public or undocumented, so a new scope fails here until decided', () => {
    const classified = [...EXPECTED_PUBLIC, ...EXPECTED_UNDOCUMENTED];
    expect(new Set(classified).size).toBe(classified.length);
    expect([...classified].sort()).toEqual(Object.values(ApiKeyScope).sort());
  });

  it('derives the published and undocumented lists from that classification', () => {
    expect([...PUBLIC_DOC_API_KEY_SCOPES].sort()).toEqual([...EXPECTED_PUBLIC].sort());
    expect(new Set(UNDOCUMENTED_API_KEY_SCOPES)).toEqual(EXPECTED_UNDOCUMENTED);
  });

  it('publishes no confined scope except the customer-minted skills:read, slack:post and the two functions scopes', () => {
    const customerMinted: readonly ApiKeyScope[] = [
      ApiKeyScope.SKILLS_READ,
      ApiKeyScope.SLACK_POST,
      ApiKeyScope.FUNCTIONS_INVOKE,
      ApiKeyScope.FUNCTIONS_AUTHOR,
    ];
    for (const scope of CONFINED_API_KEY_SCOPES.filter(s => !customerMinted.includes(s))) {
      expect(PUBLIC_DOC_API_KEY_SCOPES).not.toContain(scope);
    }
  });
});

describe('MCP key scopes', () => {
  it('forbids nothing the allowlist grants', () => {
    const allowed = MCP_API_KEY_SCOPES as readonly string[];
    expect(MCP_FORBIDDEN_API_KEY_SCOPES.filter(scope => allowed.includes(scope))).toEqual([]);
  });

  it('keeps the families the MCP route admits confined and off MCP keys', () => {
    const family = MCP_ROUTE_CONFINED_SCOPE_FAMILIES.flat();
    expect(family.filter(scope => !CONFINED_API_KEY_SCOPES.includes(scope))).toEqual([]);
    expect(family.filter(scope => MCP_API_KEY_SCOPES.includes(scope))).toEqual([]);
  });

  it.each([
    [[ApiKeyScope.EMAIL_CAMPAIGNS_WRITE], true],
    [[ApiKeyScope.EMAIL_CAMPAIGNS_WRITE, ApiKeyScope.ME_READ], false],
    [[ApiKeyScope.QA_INGEST], false],
    [[ApiKeyScope.ME_READ], false],
    [[], false],
  ])('admits %j to the MCP route as a confined set: %s', (scopes, admitted) => {
    expect(isMcpRouteConfinedScopeSet(scopes)).toBe(admitted);
  });

  it('allows the opt-in AI, skill-authoring and toolset scopes', () => {
    expect(MCP_OPT_IN_API_KEY_SCOPES).toEqual([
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
    ]);
    expect(MCP_OPT_IN_API_KEY_SCOPES.every(scope => MCP_API_KEY_SCOPES.includes(scope))).toBe(true);
  });

  it('lets an MCP key hold functions scopes beside ordinary ones, which a dashboard key cannot', () => {
    const scopes = [ApiKeyScope.ME_READ, ApiKeyScope.FUNCTIONS_INVOKE];
    expect(isMintableConfinedScopeSet(scopes, { explicitScopeOnly: true })).toBe(true);
    expect(isMintableConfinedScopeSet(scopes)).toBe(false);
  });

  it('lets an MCP key hold the Bob scopes', () => {
    const scopes = [ApiKeyScope.ME_READ, ApiKeyScope.BOB_READ, ApiKeyScope.BOB_RUN];
    expect(isMintableConfinedScopeSet(scopes, { explicitScopeOnly: true })).toBe(true);
  });

  it('lets an MCP key read and search data lakes', () => {
    expect(MCP_API_KEY_SCOPES).toEqual(expect.arrayContaining([ApiKeyScope.DATALAKE_READ, ApiKeyScope.DATALAKE_QUERY]));
    const scopes = [ApiKeyScope.READ_NOTEBOOKS, ApiKeyScope.DATALAKE_READ, ApiKeyScope.DATALAKE_QUERY];
    expect(isMintableConfinedScopeSet(scopes, { explicitScopeOnly: true })).toBe(true);
  });
});

describe('NON_SPENDING_API_KEY_SCOPES', () => {
  it('lists the read and publish scopes an account without paid standing may hold', () => {
    expect([...NON_SPENDING_API_KEY_SCOPES].sort()).toEqual(
      [
        ApiKeyScope.ME_READ,
        ApiKeyScope.READ_NOTEBOOKS,
        ApiKeyScope.READ_FILES,
        ApiKeyScope.READ_PROJECTS,
        ApiKeyScope.DATALAKE_READ,
        ApiKeyScope.ARTIFACTS_PUBLISH,
      ].sort()
    );
  });

  it.each([
    ApiKeyScope.AI_CHAT,
    ApiKeyScope.AI_GENERATE,
    ApiKeyScope.AI_DECIDE,
    ApiKeyScope.DATALAKE_QUERY,
    ApiKeyScope.WRITE_AGENTS,
    ApiKeyScope.FUNCTIONS_INVOKE,
    ApiKeyScope.FUNCTIONS_AUTHOR,
  ])('treats %s as spending', scope => {
    expect(isNonSpendingApiKeyScope(scope)).toBe(false);
  });

  it('treats an unknown scope as spending', () => {
    expect(isNonSpendingApiKeyScope('future:scope')).toBe(false);
  });
});
