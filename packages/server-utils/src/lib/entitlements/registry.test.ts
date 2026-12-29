import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';

// Env domain grants feed the known keys at module load, so the fingerprint below must not see them.
vi.hoisted(() => {
  delete process.env.NEXT_PUBLIC_PREMIUM_DOMAIN_GRANTS;
});

// Hermetic against whatever overlay is mounted: this suite pins the built-in rows on their own.
vi.mock('../../premium-generated/premiumEntitlementGrants.generated', () => ({ premiumEntitlementGrants: {} }));

import {
  __registryRows,
  MAX_CONTRIBUTED_SIGNUP_CREDITS,
  mergeContributedRows,
  TAG_GRANTS,
  allKnownEntitlementKeys,
  entitlementsForEmail,
  entitlementsForPriceIds,
  entitlementsForTags,
  grantTagForEntitlement,
  isDatalakeEntitlementKey,
  normalizeTag,
  resolveEntitlements,
  signupCreditsForEmail,
  signupCreditsForKeys,
  SIGNUP_CREDITS,
  KNOWN_ENTITLEMENT_KEYS,
  unknownEntitlementKeys,
  BYPASS_EXEMPT_ENTITLEMENTS,
  isBypassExemptEntitlement,
  EMBED_WHITELABEL_ENTITLEMENT_KEY,
  IMPLIED_ENTITLEMENTS,
  applyImpliedEntitlements,
  isReservedContributionKey,
  ORGANIZATION_GRANTABLE_ENTITLEMENT_KEYS,
} from './registry';
import { PAID_PLAN_ENTITLEMENT_KEY } from '@bike4mind/common';
import { SUBSCRIBER_ENTITLEMENT_KEYS } from '../../entitlements/paidStanding';

// Behavior tests are table-driven over the real registry rows (no product
// literals here - product names in this file would trip the module boundary
// guard). The invariant tests below are the CI tripwire for config mistakes.
// The price-row check is now LIVE: PRICE_STAGED_ROWS has at least one real product
// row, and the staged price ids resolve from NEXT_PUBLIC_STRIPE_PRICE_* env vars
// seeded in vitest.setup.ts. It validates the wiring shape (both stages
// resolve to a real `price_` id) - it cannot detect a deployment that forgets to
// set the real prod var, which is inherent to build-time NEXT_PUBLIC_* inlining.

// The built-in rows as written, before merging normalizes and de-duplicates them, so a bad
// built-in edit fails here instead of being silently repaired.
const builtIn = __registryRows.builtInRows;

describe('registry invariants', () => {
  it('every price row has a real Stripe price id for both stages (no empty/placeholder fill-in)', () => {
    // Validate BOTH stages from the staged rows - the isTestMode ternary only
    // resolves one id at import (test-mode in CI), so checking the resolved
    // `priceRows` alone would let a placeholder prod id ship to production.
    for (const row of __registryRows.stagedPriceRows) {
      for (const priceId of [row.priceIds.test, row.priceIds.prod]) {
        expect(priceId, 'priceId must not be empty').toBeTruthy();
        expect(priceId, 'priceId must be a real Stripe id (both stages)').toMatch(/^price_(?!<)/);
      }
      expect(row.entitlements.length).toBeGreaterThan(0);
    }
  });

  it('every entitlement key and grant tag is already in canonical (normalized) form', () => {
    const allKeys = [
      ...__registryRows.priceRows.flatMap(r => r.entitlements),
      ...builtIn.tagGrantRows.flatMap(r => r.entitlements),
      ...__registryRows.domainGrantRows.flatMap(r => r.entitlements),
    ];
    for (const key of allKeys) {
      expect(key).toBe(normalizeTag(key));
    }
    for (const row of builtIn.tagGrantRows) {
      expect(row.tag).toBe(normalizeTag(row.tag));
    }
    for (const row of __registryRows.domainGrantRows) {
      expect(row.domain).toBe(normalizeTag(row.domain));
    }
  });

  // PRICE_ENTITLEMENTS / TAG_GRANTS are built via `new Map(rows.map(...))`, so a
  // duplicate key (priceId, or normalized tag) silently last-wins and drops the
  // earlier row's entitlements at runtime. Guard the config against that and
  // against grant rows that map to nothing - both are silent Q2+ footguns.
  it('has no duplicate priceId rows (Map build would silently drop the earlier one)', () => {
    const priceIds = __registryRows.priceRows.map(r => r.priceId);
    expect(new Set(priceIds).size).toBe(priceIds.length);
  });

  it('has no duplicate tag-grant rows after normalization', () => {
    const tags = builtIn.tagGrantRows.map(r => normalizeTag(r.tag));
    expect(new Set(tags).size).toBe(tags.length);
  });

  it('every tag-grant row maps to at least one entitlement key', () => {
    for (const row of builtIn.tagGrantRows) {
      expect(row.entitlements.length, `tag '${row.tag}' grants nothing`).toBeGreaterThan(0);
    }
  });

  it('has no duplicate domain-grant rows after normalization', () => {
    const domains = __registryRows.domainGrantRows.map(r => normalizeTag(r.domain));
    expect(new Set(domains).size).toBe(domains.length);
  });

  it('every domain-grant row maps to at least one entitlement key', () => {
    for (const row of __registryRows.domainGrantRows) {
      expect(row.entitlements.length, `domain '${row.domain}' grants nothing`).toBeGreaterThan(0);
    }
  });

  // SIGNUP_CREDITS is built via `new Map(rows.map(...))` keyed on the normalized
  // entitlement key - same silent-last-wins duplicate hazard as the grant maps.
  it('every signup-credit row is keyed in canonical (normalized) form', () => {
    for (const row of builtIn.signupCreditRows) {
      expect(row.key).toBe(normalizeTag(row.key));
    }
  });

  it('has no duplicate signup-credit rows after normalization', () => {
    const keys = builtIn.signupCreditRows.map(r => normalizeTag(r.key));
    expect(new Set(keys).size).toBe(keys.length);
  });

  it('every signup-credit row grants a positive, finite credit amount', () => {
    for (const row of builtIn.signupCreditRows) {
      expect(Number.isInteger(row.credits), `signup credit for '${row.key}' must be an integer`).toBe(true);
      expect(row.credits, `signup credit for '${row.key}' must be positive`).toBeGreaterThan(0);
      expect(row.credits, `signup credit for '${row.key}' exceeds the contribution cap`).toBeLessThanOrEqual(
        MAX_CONTRIBUTED_SIGNUP_CREDITS
      );
    }
  });
});

describe('implied-entitlement invariants', () => {
  it('every implied row is in canonical form and implies at least one key', () => {
    for (const row of builtIn.impliedRows) {
      expect(row.ifHeld).toBe(normalizeTag(row.ifHeld));
      expect(row.alsoGrant.length, `'${row.ifHeld}' implies nothing`).toBeGreaterThan(0);
      for (const key of row.alsoGrant) expect(key).toBe(normalizeTag(key));
    }
  });

  it('has no duplicate ifHeld rows (Map build would silently drop the earlier one)', () => {
    const heads = builtIn.impliedRows.map(r => normalizeTag(r.ifHeld));
    expect(new Set(heads).size).toBe(heads.length);
  });

  it('only implies between known grantable keys, never a key from itself', () => {
    const known = new Set(KNOWN_ENTITLEMENT_KEYS);
    for (const row of builtIn.impliedRows) {
      expect(known.has(row.ifHeld), `'${row.ifHeld}' is not a known key`).toBe(true);
      for (const key of row.alsoGrant) {
        expect(known.has(key), `'${key}' is not a known key`).toBe(true);
        expect(key).not.toBe(row.ifHeld);
      }
    }
  });

  it('only implies between known keys over the merged rows too', () => {
    const known = new Set(KNOWN_ENTITLEMENT_KEYS);
    for (const row of __registryRows.impliedRows) {
      expect(known.has(row.ifHeld), `'${row.ifHeld}' is not a known key`).toBe(true);
      for (const key of row.alsoGrant) expect(known.has(key), `'${key}' is not a known key`).toBe(true);
    }
  });

  // `signupCreditsForKeys` zeroes a key another held key implies, so an implying
  // key must be worth at least as much as anything it implies - otherwise a
  // bundle would under-pay versus holding the implied key directly. Checked over
  // the full closure (chains included), not just direct alsoGrant rows.
  it('every implying key pays at least as much signup credits as the keys it implies', () => {
    for (const row of builtIn.impliedRows) {
      const sourceCredits = SIGNUP_CREDITS.get(normalizeTag(row.ifHeld)) ?? 0;
      // slice(1) drops the implying key itself; the rest is everything it reaches through chains.
      for (const key of applyImpliedEntitlements([row.ifHeld]).slice(1)) {
        const impliedCredits = SIGNUP_CREDITS.get(key) ?? 0;
        expect(
          sourceCredits,
          `'${row.ifHeld}' (${sourceCredits}) must pay >= its implied '${key}' (${impliedCredits})`
        ).toBeGreaterThanOrEqual(impliedCredits);
      }
    }
  });
});

describe('applyImpliedEntitlements', () => {
  it('adds every implied key for each real row, after the input keys', () => {
    for (const row of __registryRows.impliedRows) {
      expect(applyImpliedEntitlements(['other', row.ifHeld.toUpperCase()])).toEqual([
        'other',
        row.ifHeld,
        ...row.alsoGrant.filter(key => key !== 'other'),
      ]);
    }
  });

  it('leaves a set with no implying key unchanged (normalized, de-duplicated, order kept)', () => {
    expect(applyImpliedEntitlements(['B', 'a', 'b', ' '])).toEqual(['b', 'a']);
  });

  it('does not duplicate an implied key that is already held', () => {
    expect(applyImpliedEntitlements(['b', 'a'], new Map([['a', ['b']]]))).toEqual(['b', 'a']);
  });

  it('resolves a chain fully and terminates on a cycle, deterministically', () => {
    const chain = new Map([
      ['a', ['b']],
      ['b', ['c', 'a']],
      ['c', ['d']],
    ]);
    expect(applyImpliedEntitlements(['a'], chain)).toEqual(['a', 'b', 'c', 'd']);
    expect(applyImpliedEntitlements(['c', 'a'], chain)).toEqual(['c', 'a', 'd', 'b']);
  });
});

describe('implied-entitlement graph safety', () => {
  // Every key reachable from `start` through IMPLIED_ENTITLEMENTS chains (excluding `start`
  // unless a cycle leads back to it).
  const reachableFrom = (start: string): Set<string> => {
    const reached = new Set<string>();
    const queue = [...(IMPLIED_ENTITLEMENTS.get(start) ?? [])];
    while (queue.length > 0) {
      const key = queue.shift()!;
      if (reached.has(key)) continue;
      reached.add(key);
      queue.push(...(IMPLIED_ENTITLEMENTS.get(key) ?? []));
    }
    return reached;
  };

  it('is acyclic: no implying key can reach itself through chains', () => {
    for (const ifHeld of IMPLIED_ENTITLEMENTS.keys()) {
      expect(reachableFrom(ifHeld).has(ifHeld), `'${ifHeld}' implies itself`).toBe(false);
    }
  });

  it('never implies a bypass-exempt key or a datalake grant (both need a literal grant)', () => {
    for (const ifHeld of IMPLIED_ENTITLEMENTS.keys()) {
      for (const key of reachableFrom(ifHeld)) {
        expect(isBypassExemptEntitlement(key), `'${key}' is bypass-exempt`).toBe(false);
        expect(BYPASS_EXEMPT_ENTITLEMENTS.has(key)).toBe(false);
        expect(isDatalakeEntitlementKey(key), `'${key}' is a datalake grant`).toBe(false);
      }
    }
    expect(BYPASS_EXEMPT_ENTITLEMENTS.has(EMBED_WHITELABEL_ENTITLEMENT_KEY)).toBe(true);
  });

  it('implies nothing from questmaster:pro alone', () => {
    expect(applyImpliedEntitlements(['questmaster:pro'])).toEqual(['questmaster:pro']);
  });

  it('keeps a pre-existing key in its input position when it is also implied', () => {
    const chain = new Map([['acme:pro', ['bundle:pro']]]);
    expect(applyImpliedEntitlements(['bundle:pro', 'other', 'acme:pro'], chain)).toEqual([
      'bundle:pro',
      'other',
      'acme:pro',
    ]);
  });

  it('skips non-string entries instead of throwing', () => {
    const chain = new Map([['acme:pro', ['bundle:pro']]]);
    expect(applyImpliedEntitlements([123, null, 'Acme:Pro'] as unknown as string[], chain)).toEqual([
      'acme:pro',
      'bundle:pro',
    ]);
  });
});

describe('questmaster:pro grants', () => {
  it('never passes a self-assignable source: tag through as an entitlement key', () => {
    expect([...entitlementsForTags(['source:acme', ' Source:Acme ', 'vip'])]).toEqual(['vip']);
  });

  // Without an overlay, core neither tag-grants nor lists questmaster:pro (a credit row alone does
  // not make a key known); paid standing still grants it at request time.
  it('has no core grant tag and is not a known key without an overlay', () => {
    expect(__registryRows.contributedRows).toEqual({});
    expect(grantTagForEntitlement('questmaster:pro')).toBeUndefined();
    expect(entitlementsForTags(['QuestMaster-Pro'])).not.toContain('questmaster:pro');
    expect(KNOWN_ENTITLEMENT_KEYS).not.toContain('questmaster:pro');
    expect(SUBSCRIBER_ENTITLEMENT_KEYS).toContain('questmaster:pro');
  });

  it('does NOT grant questmaster:pro from the existing QuestMaster cohort tag, in any casing', () => {
    for (const tag of ['QuestMaster', 'questmaster', ' QUESTMASTER ']) {
      expect(applyImpliedEntitlements(entitlementsForTags([tag]))).not.toContain('questmaster:pro');
    }
    expect(__registryRows.tagGrantRows.map(row => normalizeTag(row.tag))).not.toContain('questmaster');
  });
});

describe('signupCreditsForKeys (pinned amounts)', () => {
  it('pays 250,000 for questmaster:pro alone', () => {
    expect(signupCreditsForKeys(['questmaster:pro'])).toBe(250_000);
  });

  it('pays once (not twice) when a key and the key it implies are both held', () => {
    const credits = new Map([
      ['acme:pro', 250_000],
      ['questmaster:pro', 250_000],
    ]);
    const chain = new Map([['acme:pro', ['questmaster:pro']]]);
    expect(signupCreditsForKeys(['acme:pro', 'questmaster:pro'], credits, chain)).toBe(250_000);
    expect(signupCreditsForKeys(['questmaster:pro', 'Acme:Pro', 'acme:pro'], credits, chain)).toBe(250_000);
  });

  it('still sums two unrelated products', () => {
    // No unrelated paying pair exists in today's rows, so pin the rule with a fixture map.
    const credits = new Map([
      ['acme:pro', 250_000],
      ['unrelated:pro', 100_000],
    ]);
    const chain = new Map([['acme:pro', ['questmaster:pro']]]);
    expect(signupCreditsForKeys(['acme:pro', 'unrelated:pro'], credits)).toBe(350_000);
    expect(signupCreditsForKeys(['acme:pro', 'questmaster:pro', 'unrelated:pro'], credits, chain)).toBe(350_000);
  });

  it('counts a key implied through a chain as zero', () => {
    const credits = new Map([
      ['a', 10],
      ['b', 20],
      ['c', 40],
    ]);
    const chain = new Map([
      ['a', ['b']],
      ['b', ['c']],
    ]);
    expect(signupCreditsForKeys(['c', 'a'], credits, chain)).toBe(10);
    expect(signupCreditsForKeys(['b', 'c'], credits, chain)).toBe(20);
  });
});

describe('normalizeTag', () => {
  it('lowercases and trims', () => {
    expect(normalizeTag('  SomeTag ')).toBe('sometag');
  });
});

describe('entitlementsForTags', () => {
  it('passes every tag through as its own key, normalized (1:1 rule)', () => {
    expect(entitlementsForTags(['Analyst', 'OTHER'])).toEqual(new Set(['analyst', 'other']));
  });

  it('applies every TAG_GRANTS remap row case-insensitively, on top of the passthrough', () => {
    for (const row of __registryRows.tagGrantRows) {
      const granted = entitlementsForTags([row.tag.toUpperCase()]);
      expect(granted.has(row.tag)).toBe(true); // 1:1 passthrough survives the remap
      for (const key of row.entitlements) {
        expect(granted.has(key)).toBe(true);
      }
    }
  });

  it('ignores empty/whitespace tags', () => {
    expect(entitlementsForTags(['', '   '])).toEqual(new Set());
  });
});

describe('entitlementsForPriceIds', () => {
  it('returns nothing for unknown price ids', () => {
    expect(entitlementsForPriceIds(['price_unknown'])).toEqual(new Set());
  });

  it('resolves every registered price row, deduplicating across rows', () => {
    for (const row of __registryRows.priceRows) {
      const granted = entitlementsForPriceIds([row.priceId, row.priceId]);
      expect(granted).toEqual(new Set(row.entitlements));
    }
  });
});

describe('entitlementsForEmail', () => {
  // Table-driven over the real domain-grant rows (no product literals - keeps
  // this file boundary-clean and auto-covers rows added later).
  const grantRow = __registryRows.domainGrantRows[0];
  const grantDomain = grantRow?.domain;

  it('grants the domain row keys for a verified email in that domain', () => {
    for (const row of __registryRows.domainGrantRows) {
      expect(entitlementsForEmail(`person@${row.domain}`, true)).toEqual(new Set(row.entitlements));
    }
  });

  it('matches the domain case-insensitively (local part and domain casing ignored)', () => {
    if (!grantRow) return;
    expect(entitlementsForEmail(`Person.Name@${grantDomain!.toUpperCase()}`, true)).toEqual(
      new Set(grantRow.entitlements)
    );
  });

  it('grants nothing when the email is not verified', () => {
    if (!grantRow) return;
    expect(entitlementsForEmail(`person@${grantDomain}`, false)).toEqual(new Set());
    expect(entitlementsForEmail(`person@${grantDomain}`, null)).toEqual(new Set());
    expect(entitlementsForEmail(`person@${grantDomain}`, undefined)).toEqual(new Set());
  });

  it('grants nothing for a domain with no grant row, even when verified', () => {
    expect(entitlementsForEmail('person@example.com', true)).toEqual(new Set());
  });

  it('grants nothing for a missing, empty, or malformed email', () => {
    expect(entitlementsForEmail(null, true)).toEqual(new Set());
    expect(entitlementsForEmail(undefined, true)).toEqual(new Set());
    expect(entitlementsForEmail('', true)).toEqual(new Set());
    expect(entitlementsForEmail('no-at-sign', true)).toEqual(new Set());
    expect(entitlementsForEmail('trailing@', true)).toEqual(new Set());
  });

  it('matches the domain after the LAST @ (sub-addressing / quirky locals)', () => {
    if (!grantRow) return;
    expect(entitlementsForEmail(`weird@local@${grantDomain}`, true)).toEqual(new Set(grantRow.entitlements));
  });
});

describe('signupCreditsForEmail', () => {
  // Expected credit for a domain = SUM of the signup-credit amount for each key
  // the domain confers. Derived from the real rows (no product literals) so this
  // auto-covers domains/products added later.
  const creditForKey = new Map(__registryRows.signupCreditRows.map(r => [normalizeTag(r.key), r.credits]));
  const expectedForRow = (row: { entitlements: string[] }) =>
    row.entitlements.reduce((sum, key) => sum + (creditForKey.get(normalizeTag(key)) ?? 0), 0);

  it('sums the signup-credit amount over every entitlement a verified domain email confers (no cap)', () => {
    for (const row of __registryRows.domainGrantRows) {
      expect(signupCreditsForEmail(`person@${row.domain}`, true)).toBe(expectedForRow(row));
    }
  });

  it('grants a two-product domain the sum of both keys (additive, uncapped)', () => {
    const twoProduct = __registryRows.domainGrantRows.find(r => r.entitlements.length >= 2);
    if (!twoProduct) return;
    const expected = expectedForRow(twoProduct);
    // Two-product domains sum strictly more than any single key contributes.
    expect(expected).toBeGreaterThan(
      Math.max(...twoProduct.entitlements.map(k => creditForKey.get(normalizeTag(k)) ?? 0))
    );
    expect(signupCreditsForEmail(`person@${twoProduct.domain}`, true)).toBe(expected);
  });

  it('matches the domain case-insensitively', () => {
    const row = __registryRows.domainGrantRows[0];
    if (!row) return;
    expect(signupCreditsForEmail(`Person@${row.domain.toUpperCase()}`, true)).toBe(expectedForRow(row));
  });

  it('grants nothing when the email is unverified', () => {
    const row = __registryRows.domainGrantRows[0];
    if (!row) return;
    expect(signupCreditsForEmail(`person@${row.domain}`, false)).toBe(0);
    expect(signupCreditsForEmail(`person@${row.domain}`, null)).toBe(0);
    expect(signupCreditsForEmail(`person@${row.domain}`, undefined)).toBe(0);
  });

  it('grants nothing for a non-domain-grant, missing, or malformed email', () => {
    expect(signupCreditsForEmail('person@example.com', true)).toBe(0);
    expect(signupCreditsForEmail(null, true)).toBe(0);
    expect(signupCreditsForEmail(undefined, true)).toBe(0);
    expect(signupCreditsForEmail('', true)).toBe(0);
    expect(signupCreditsForEmail('no-at-sign', true)).toBe(0);
  });
});

describe('allKnownEntitlementKeys', () => {
  it('includes every entitlement key granted by any tag, domain, or price row', () => {
    const known = new Set(allKnownEntitlementKeys());
    for (const row of __registryRows.tagGrantRows) {
      for (const key of row.entitlements) expect(known.has(key)).toBe(true);
    }
    for (const row of __registryRows.domainGrantRows) {
      for (const key of row.entitlements) expect(known.has(key)).toBe(true);
    }
    for (const row of __registryRows.priceRows) {
      for (const key of row.entitlements) expect(known.has(key)).toBe(true);
    }
  });

  it('has no duplicates', () => {
    const known = allKnownEntitlementKeys();
    expect(new Set(known).size).toBe(known.length);
  });

  // The real catalog may hold no implied row at all, so it cannot detect a dropped implied loop.
  // Inject a key with no grant row of its own: it must still reach the catalog
  // (the Product Access / partner-rule option set) and pass the write-boundary check.
  it('includes a key that is only ever implied', () => {
    const implications = new Map([['x:a', ['only:implied']]]);
    const known = allKnownEntitlementKeys(implications);
    expect(known).toContain('only:implied');
    expect(unknownEntitlementKeys(['only:implied'], new Set(known))).toEqual([]);
  });

  // Deleting the embed-whitelabel grant row silently un-gates nothing (the key
  // simply stops being grantable), so pin its presence and grant path explicitly.
  it('includes the embed whitelabel key with its comp-tag grant path', () => {
    expect(KNOWN_ENTITLEMENT_KEYS).toContain('embed:whitelabel');
    expect(grantTagForEntitlement('embed:whitelabel')).toBe('embed-whitelabel');
  });
});

describe('grantTagForEntitlement', () => {
  it('resolves the granting tag for every key a tag-grant row confers', () => {
    for (const row of __registryRows.tagGrantRows) {
      for (const key of row.entitlements) {
        expect(grantTagForEntitlement(key)).toBe(normalizeTag(row.tag));
      }
    }
  });

  it('is case-insensitive on the input key', () => {
    const row = __registryRows.tagGrantRows[0];
    if (!row?.entitlements[0]) return;
    expect(grantTagForEntitlement(row.entitlements[0].toUpperCase())).toBe(normalizeTag(row.tag));
  });

  it('returns undefined for a key with no tag-based grant path', () => {
    expect(grantTagForEntitlement('no-such-entitlement-key')).toBeUndefined();
  });
});

describe('resolveEntitlements', () => {
  it('unions tag-derived and price-derived keys without duplicates', () => {
    const keys = resolveEntitlements({ tags: ['Analyst', 'analyst'], activePriceIds: [] });
    expect(keys).toEqual(['analyst']);
  });

  it('unions verified-email-domain keys with tag- and price-derived keys', () => {
    const grantRow = __registryRows.domainGrantRows[0];
    if (!grantRow) return;
    const keys = resolveEntitlements({
      tags: ['Analyst'],
      activePriceIds: [],
      email: `person@${grantRow.domain}`,
      emailVerified: true,
    });
    expect(new Set(keys)).toEqual(new Set(['analyst', ...grantRow.entitlements]));
  });

  it('omits email-domain keys when the email is unverified', () => {
    const grantRow = __registryRows.domainGrantRows[0];
    if (!grantRow) return;
    expect(
      resolveEntitlements({ tags: [], activePriceIds: [], email: `person@${grantRow.domain}`, emailVerified: false })
    ).toEqual([]);
  });

  it('returns empty for a user with no tags, no subscriptions, and no email', () => {
    expect(resolveEntitlements({ tags: [], activePriceIds: [] })).toEqual([]);
  });
});

describe('KNOWN_ENTITLEMENT_KEYS / unknownEntitlementKeys', () => {
  it('is the sorted union of every grant source, deduped (matches allKnownEntitlementKeys)', () => {
    const expected = Array.from(
      new Set(
        [...__registryRows.priceRows, ...__registryRows.tagGrantRows, ...__registryRows.domainGrantRows]
          .flatMap(r => r.entitlements)
          .concat(__registryRows.impliedRows.flatMap(r => r.alsoGrant))
      )
    ).sort();
    expect([...KNOWN_ENTITLEMENT_KEYS]).toEqual(expected);
    expect([...KNOWN_ENTITLEMENT_KEYS]).toEqual([...allKnownEntitlementKeys()].sort());
    expect(new Set(KNOWN_ENTITLEMENT_KEYS).size).toBe(KNOWN_ENTITLEMENT_KEYS.length);
  });

  it('flags keys the registry does not recognize (normalized, de-duplicated)', () => {
    const known = KNOWN_ENTITLEMENT_KEYS[0];
    expect(unknownEntitlementKeys([known])).toEqual([]);
    expect(unknownEntitlementKeys([`${known}`, ' BOGUS:key ', 'bogus:key'])).toEqual(['bogus:key']);
  });

  it('treats a known key as known regardless of case/whitespace', () => {
    const known = KNOWN_ENTITLEMENT_KEYS[0];
    expect(unknownEntitlementKeys([` ${known.toUpperCase()} `])).toEqual([]);
  });

  it('treats a well-formed datalake:<slug> key as known without listing it', () => {
    expect(KNOWN_ENTITLEMENT_KEYS).not.toContain('datalake:acme-legal');
    expect(unknownEntitlementKeys(['datalake:acme-legal'])).toEqual([]);
    expect(unknownEntitlementKeys([' DataLake:Acme-Legal '])).toEqual([]);
  });

  it('still flags a malformed datalake key as unknown', () => {
    expect(unknownEntitlementKeys(['datalake:'])).toEqual(['datalake:']);
    expect(unknownEntitlementKeys(['datalake:-leading-hyphen'])).toEqual(['datalake:-leading-hyphen']);
    expect(unknownEntitlementKeys(['datalake:Bad_Char'])).toEqual(['datalake:bad_char']);
    expect(unknownEntitlementKeys(['datalakes:acme'])).toEqual(['datalakes:acme']);
  });
});

describe('isDatalakeEntitlementKey', () => {
  it('recognizes datalake:<slug> for a valid lake-slug shape', () => {
    expect(isDatalakeEntitlementKey('datalake:acme-legal')).toBe(true);
    expect(isDatalakeEntitlementKey('datalake:ab')).toBe(true);
  });

  it('rejects an empty slug, invalid slug characters, or a lookalike prefix', () => {
    expect(isDatalakeEntitlementKey('datalake:')).toBe(false);
    expect(isDatalakeEntitlementKey('datalake:-abc')).toBe(false);
    expect(isDatalakeEntitlementKey('datalake:abc-')).toBe(false);
    expect(isDatalakeEntitlementKey('datalakes:acme')).toBe(false);
    expect(isDatalakeEntitlementKey('acme:pro')).toBe(false);
  });

  it('normalizes internally, so case/whitespace in the input still resolves correctly', () => {
    expect(isDatalakeEntitlementKey('  DataLake:Acme-Legal  ')).toBe(true);
    expect(isDatalakeEntitlementKey('datalake:Bad_Char')).toBe(false); // uppercase segment normalizes to `_`, still invalid
  });

  it('rejects a slug longer than a real lake slug can be (max 60, matches CreateDataLakeRequestInput)', () => {
    const maxSlug = 'a'.repeat(60);
    const tooLong = 'a'.repeat(61);
    expect(isDatalakeEntitlementKey(`datalake:${maxSlug}`)).toBe(true);
    expect(isDatalakeEntitlementKey(`datalake:${tooLong}`)).toBe(false);
    expect(unknownEntitlementKeys([`datalake:${tooLong}`])).toEqual([`datalake:${tooLong}`]);
  });
});

describe('BYPASS_EXEMPT_ENTITLEMENTS / isBypassExemptEntitlement', () => {
  it('reports the embed white-label key as bypass-exempt', () => {
    expect(isBypassExemptEntitlement(EMBED_WHITELABEL_ENTITLEMENT_KEY)).toBe(true);
  });

  it('normalizes the input before testing membership (case/whitespace insensitive)', () => {
    expect(isBypassExemptEntitlement(` ${EMBED_WHITELABEL_ENTITLEMENT_KEY.toUpperCase()} `)).toBe(true);
  });

  it('reports a non-exempt known key as not bypass-exempt', () => {
    const nonExempt = KNOWN_ENTITLEMENT_KEYS.find(k => k !== EMBED_WHITELABEL_ENTITLEMENT_KEY);
    if (!nonExempt) throw new Error('fixture assumption: registry has a non-exempt key besides embed white-label');
    expect(isBypassExemptEntitlement(nonExempt)).toBe(false);
  });

  it('has exactly one member - a new exemption is a deliberate test change, not a silent add', () => {
    expect(BYPASS_EXEMPT_ENTITLEMENTS.size).toBe(1);
  });

  it('every exempt key is a real known entitlement (guards a typo that would never match)', () => {
    for (const key of BYPASS_EXEMPT_ENTITLEMENTS) {
      expect(KNOWN_ENTITLEMENT_KEYS).toContain(key);
    }
  });
});

describe('built-in rows with no contribution', () => {
  const { builtInRows } = __registryRows;

  // Literal fingerprint of the base branch's tag, implied and signup-credit maps and known keys.
  // A built-in row edit changes it on purpose; update the hash in the same change.
  it('serve every derived map unchanged', () => {
    const fingerprint = createHash('sha256')
      .update(
        JSON.stringify({
          tagGrants: [...TAG_GRANTS],
          implied: [...IMPLIED_ENTITLEMENTS],
          signupCredits: [...SIGNUP_CREDITS],
          known: KNOWN_ENTITLEMENT_KEYS,
        })
      )
      .digest('hex');

    expect(__registryRows.contributedRows).toEqual({});
    expect(__registryRows.rejectedContributions).toEqual([]);
    expect(fingerprint).toBe('f4828f13adea9983b38a2734cce98751868eb28175b7f583f12ad74e20ea3b2d');
  });

  it('keep every built-in key known', () => {
    const builtInKeys = [
      ...builtInRows.tagGrantRows.flatMap(row => row.entitlements),
      ...builtInRows.impliedRows.flatMap(row => row.alsoGrant),
    ];
    expect(builtInKeys.length).toBeGreaterThan(0);
    expect(unknownEntitlementKeys(builtInKeys)).toEqual([]);
    expect(KNOWN_ENTITLEMENT_KEYS).toEqual([...allKnownEntitlementKeys()].sort());
  });

  it('are unchanged by a contribution that repeats them', () => {
    const repeated = mergeContributedRows(builtInRows, {
      tagGrants: builtInRows.tagGrantRows.map(row => ({ tag: row.tag.toUpperCase(), entitlements: row.entitlements })),
      impliedEntitlements: builtInRows.impliedRows,
      signupCredits: builtInRows.signupCreditRows,
      internalStaffEntitlements: builtInRows.internalStaffEntitlements,
    });
    expect(repeated).toEqual(mergeContributedRows(builtInRows, {}));
    expect(repeated.tagGrantRows).toEqual(builtInRows.tagGrantRows);
  });
});

describe('the contribution this build generated', () => {
  it('merges with nothing dropped and keeps the registry invariants', async () => {
    const { premiumEntitlementGrants } = await vi.importActual<
      typeof import('../../premium-generated/premiumEntitlementGrants.generated')
    >('../../premium-generated/premiumEntitlementGrants.generated');
    const rejected: string[] = [];
    const merged = mergeContributedRows(builtIn, premiumEntitlementGrants, {
      otherCoreKeys: __registryRows.otherCoreKeys,
      onReject: reason => rejected.push(reason),
    });
    expect(rejected).toEqual([]);

    const builtInTags = new Map(builtIn.tagGrantRows.map(row => [normalizeTag(row.tag), row.entitlements]));
    const builtInKeys = new Set(builtIn.tagGrantRows.flatMap(row => row.entitlements));
    for (const row of merged.tagGrantRows) {
      if (builtInTags.has(row.tag)) {
        expect(row.entitlements, `built-in tag '${row.tag}' changed`).toEqual(builtInTags.get(row.tag));
      } else {
        for (const key of row.entitlements) expect(builtInKeys.has(key), `'${row.tag}' grants '${key}'`).toBe(false);
      }
    }
    for (const row of merged.impliedRows) {
      expect(row.alsoGrant.length).toBeGreaterThan(0);
      expect(row.alsoGrant).not.toContain(row.ifHeld);
    }
    for (const row of merged.signupCreditRows) {
      expect(Number.isInteger(row.credits) && row.credits > 0, `credit for '${row.key}'`).toBe(true);
    }
  });
});

describe('ORGANIZATION_GRANTABLE_ENTITLEMENT_KEYS', () => {
  it('is every known key except the reserved ones', () => {
    expect([...ORGANIZATION_GRANTABLE_ENTITLEMENT_KEYS].sort()).toEqual(
      allKnownEntitlementKeys()
        .filter(key => !isReservedContributionKey(key))
        .sort()
    );
    expect(ORGANIZATION_GRANTABLE_ENTITLEMENT_KEYS).toContain('tavern:pro');
    expect(ORGANIZATION_GRANTABLE_ENTITLEMENT_KEYS).not.toContain(PAID_PLAN_ENTITLEMENT_KEY);
  });
});
