import { describe, it, expect } from 'vitest';
import {
  createPartnerSignupRuleSchema,
  updatePartnerSignupRuleSchema,
  normalizeSignupRuleDomain,
  PARTNER_RULE_FULL_ADMIN_FIELDS,
  partnerRuleFullAdminFields,
  partnerRuleFullAdminReason,
} from './partnerSignupRule';

describe('createPartnerSignupRuleSchema', () => {
  const base = { domain: 'partner.com', entitlements: ['acme:pro'], signupCredits: 150_000 };

  it('accepts a valid rule and defaults enabled to true', () => {
    const parsed = createPartnerSignupRuleSchema.parse(base);
    expect(parsed.enabled).toBe(true);
    expect(parsed.domain).toBe('partner.com');
    expect(parsed.entitlements).toEqual(['acme:pro']);
  });

  it('trims tags, keeps their case, and drops duplicates', () => {
    const parsed = createPartnerSignupRuleSchema.parse({ ...base, tags: [' Partner ', 'Partner', 'cohort-a'] });
    expect(parsed.tags).toEqual(['Partner', 'cohort-a']);
  });

  it('leaves tags undefined when omitted', () => {
    expect(createPartnerSignupRuleSchema.parse(base).tags).toBeUndefined();
  });

  it('rejects an empty tag and more than 20 tags', () => {
    expect(() => createPartnerSignupRuleSchema.parse({ ...base, tags: ['  '] })).toThrow();
    const tooMany = Array.from({ length: 21 }, (_, i) => `tag-${i}`);
    expect(() => createPartnerSignupRuleSchema.parse({ ...base, tags: tooMany })).toThrow();
  });

  it('rejects the system-managed pending-free-credits tag', () => {
    expect(() => createPartnerSignupRuleSchema.parse({ ...base, tags: ['pending-free-credits'] })).toThrow(/reserved/);
  });

  it('accepts a subscription, trimming the price id', () => {
    const parsed = createPartnerSignupRuleSchema.parse({
      ...base,
      subscription: { priceId: ' price_pro ', durationMonths: 12 },
    });
    expect(parsed.subscription).toEqual({ priceId: 'price_pro', durationMonths: 12 });
  });

  it('rejects subscription months outside 1..12 or fractional, and an empty price id', () => {
    for (const durationMonths of [0, 13, 1.5]) {
      expect(() =>
        createPartnerSignupRuleSchema.parse({ ...base, subscription: { priceId: 'price_pro', durationMonths } })
      ).toThrow();
    }
    expect(() =>
      createPartnerSignupRuleSchema.parse({ ...base, subscription: { priceId: '  ', durationMonths: 1 } })
    ).toThrow();
  });

  it('rejects reserved privileged tags case-insensitively', () => {
    const reserved = [
      'Developer',
      'dev',
      'developers',
      'DEV',
      'DEVELOPER',
      'Tavern',
      'QA-INGEST',
      'debugllmendpoint',
      ' opti ',
      'debugQuestMaster',
    ];
    for (const tag of reserved) {
      expect(() => createPartnerSignupRuleSchema.parse({ ...base, tags: [tag] })).toThrow(/reserved/);
    }
    expect(() => updatePartnerSignupRuleSchema.parse({ tags: ['Dev'] })).toThrow(/reserved/);
  });

  it('accepts a normal tag', () => {
    expect(createPartnerSignupRuleSchema.parse({ ...base, tags: ['Partner'] }).tags).toEqual(['Partner']);
  });

  it('normalizes domain and entitlement keys to lowercase', () => {
    const parsed = createPartnerSignupRuleSchema.parse({
      ...base,
      domain: '  PARTNER.com ',
      entitlements: ['Acme:Pro'],
    });
    expect(parsed.domain).toBe('partner.com');
    expect(parsed.entitlements).toEqual(['acme:pro']);
  });

  it('accepts multi-label domains', () => {
    expect(createPartnerSignupRuleSchema.parse({ ...base, domain: 'sub.partner.co.uk' }).domain).toBe(
      'sub.partner.co.uk'
    );
  });

  it.each([
    ['a full email', 'user@partner.com'],
    ['a bare word (no TLD)', 'partner'],
    ['a path', 'partner.com/signup'],
    ['a leading hyphen', '-partner.com'],
    ['a trailing dot', 'partner.com.'],
    ['a trailing-hyphen label', 'partner-.com'],
  ])('rejects %s', (_label, domain) => {
    expect(createPartnerSignupRuleSchema.safeParse({ ...base, domain }).success).toBe(false);
  });

  it('rejects public mail providers', () => {
    for (const domain of ['gmail.com', 'outlook.com', 'proton.me']) {
      expect(createPartnerSignupRuleSchema.safeParse({ ...base, domain }).success).toBe(false);
    }
  });

  it('rejects negative or non-integer signup credits', () => {
    expect(createPartnerSignupRuleSchema.safeParse({ ...base, signupCredits: -1 }).success).toBe(false);
    expect(createPartnerSignupRuleSchema.safeParse({ ...base, signupCredits: 1.5 }).success).toBe(false);
  });

  it('allows a credits-only rule with no entitlements', () => {
    expect(createPartnerSignupRuleSchema.safeParse({ ...base, entitlements: [] }).success).toBe(true);
  });

  it('accepts a 24-char hex organizationId and allows null to clear it', () => {
    expect(createPartnerSignupRuleSchema.safeParse({ ...base, organizationId: 'a'.repeat(24) }).success).toBe(true);
    expect(createPartnerSignupRuleSchema.safeParse({ ...base, organizationId: null }).success).toBe(true);
  });

  it('rejects a malformed organizationId', () => {
    expect(createPartnerSignupRuleSchema.safeParse({ ...base, organizationId: 'not-an-id' }).success).toBe(false);
    expect(createPartnerSignupRuleSchema.safeParse({ ...base, organizationId: 'z'.repeat(24) }).success).toBe(false);
  });
});

describe('updatePartnerSignupRuleSchema', () => {
  it('allows a partial update of a single field', () => {
    const parsed = updatePartnerSignupRuleSchema.parse({ enabled: false });
    expect(parsed).toEqual({ enabled: false });
  });

  it('does NOT default enabled when omitted (an omitted field is a true no-op)', () => {
    const parsed = updatePartnerSignupRuleSchema.parse({ signupCredits: 5 });
    expect('enabled' in parsed).toBe(false);
  });

  it('rejects domain (immutable key) via strict()', () => {
    expect(updatePartnerSignupRuleSchema.safeParse({ domain: 'other.com' }).success).toBe(false);
  });

  it('rejects unknown keys via strict()', () => {
    expect(updatePartnerSignupRuleSchema.safeParse({ bogus: true }).success).toBe(false);
  });
});

describe('normalizeSignupRuleDomain', () => {
  it('trims and lowercases', () => {
    expect(normalizeSignupRuleDomain('  Partner.COM ')).toBe('partner.com');
  });
});

describe('updatePartnerSignupRuleSchema subscription', () => {
  it('accepts null to clear the subscription and leaves it undefined when omitted', () => {
    expect(updatePartnerSignupRuleSchema.parse({ subscription: null }).subscription).toBeNull();
    expect(updatePartnerSignupRuleSchema.parse({}).subscription).toBeUndefined();
  });

  it('validates a provided subscription', () => {
    expect(
      updatePartnerSignupRuleSchema.parse({ subscription: { priceId: 'price_pro', durationMonths: 6 } }).subscription
    ).toEqual({ priceId: 'price_pro', durationMonths: 6 });
    expect(() =>
      updatePartnerSignupRuleSchema.parse({ subscription: { priceId: 'price_pro', durationMonths: 13 } })
    ).toThrow();
  });
});

describe('partnerRuleFullAdminFields', () => {
  it('reports nothing for a rule that grants nothing', () => {
    expect(partnerRuleFullAdminFields({ signupCredits: 0, entitlements: [] })).toEqual([]);
    expect(
      partnerRuleFullAdminFields({ signupCredits: 0, subscription: null, grantPackageId: null, organizationId: null })
    ).toEqual([]);
    expect(partnerRuleFullAdminReason({})).toBeNull();
  });

  it('reports each granting field, in list order', () => {
    const rule = {
      entitlements: ['meetings:pro'],
      signupCredits: 1,
      subscription: { priceId: 'price_x', durationMonths: 1 },
      grantPackageId: 'pkg-1',
      organizationId: 'a'.repeat(24),
    };
    expect(partnerRuleFullAdminFields(rule)).toEqual([...PARTNER_RULE_FULL_ADMIN_FIELDS]);
    expect(partnerRuleFullAdminReason(rule)).toBe(
      'Only full administrators can save a partner signup rule that grants entitlements, signup credits, a subscription, a grant package, an organization'
    );
  });
});
