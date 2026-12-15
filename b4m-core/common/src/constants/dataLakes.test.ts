import { describe, it, expect } from 'vitest';
import {
  DATA_LAKES,
  DataLakeConfig,
  getAccessibleDataLakes,
  getDataLakeTags,
  getFileMembershipArm,
  lakeMatchesAccess,
  isReservedTagPrefix,
  effectiveTagPrefixArm,
  normalizeEntitlementKey,
  normalizeTagPrefix,
  toDataLakeConfig,
  tagPrefixesOverlap,
  tagPrefixIssue,
  submittedTagPrefix,
  MAX_TAG_PREFIX_LENGTH,
  hasBlankTagPrefixSegment,
  satisfiesTagPrefix,
  MIN_DATA_LAKE_SLUG_LENGTH,
  MAX_DATA_LAKE_SLUG_LENGTH,
  DATA_LAKE_SLUG_REGEX,
  isRegistryLakeKey,
  registryOverridingSlugs,
} from './dataLakes';

describe('registry lake keys', () => {
  it('isRegistryLakeKey matches every registry id and slug, and nothing else', () => {
    for (const config of DATA_LAKES) {
      expect(isRegistryLakeKey(config.id)).toBe(true);
      expect(isRegistryLakeKey(config.slug)).toBe(true);
    }
    expect(isRegistryLakeKey('not-a-registry-lake')).toBe(false);
  });

  it('registryOverridingSlugs keeps only org-scoped lakes', () => {
    const slugs = registryOverridingSlugs([
      { slug: 'org-lake', organizationId: 'org-1' },
      { slug: 'null-org', organizationId: null },
      { slug: 'blank-org', organizationId: '' },
      { slug: 'no-org' },
    ]);
    expect([...slugs]).toEqual(['org-lake']);
  });
});

// A dynamic (DB-registered) lake config builder. Passing dynamicDataLakes bypasses the
// hardcoded DATA_LAKES fallbacks so each case tests exactly the lakes it declares.
const lake = (overrides: Partial<DataLakeConfig> & Pick<DataLakeConfig, 'id'>): DataLakeConfig => ({
  slug: overrides.id,
  name: overrides.id,
  fileTagPrefix: `${overrides.id}:`,
  datalakeTag: `datalake:${overrides.id}`,
  ...overrides,
});

describe('getAccessibleDataLakes — any-of-declared-requirements rule', () => {
  it('a lake with NO requirement is public', () => {
    const lakes = [lake({ id: 'public' })];
    expect(getAccessibleDataLakes([], lakes, []).map(l => l.id)).toEqual(['public']);
  });

  it('a tag-only lake matches on the tag (Opti behavior, unchanged)', () => {
    // Use a tag that does NOT collide with the hardcoded DATA_LAKES (both 'Opti'), which
    // merge in as fallbacks, so this case tests exactly the one dynamic lake.
    const lakes = [lake({ id: 'team', requiredUserTag: 'special-team' })];
    expect(getAccessibleDataLakes(['special-team'], lakes).map(l => l.id)).toEqual(['team']);
    expect(getAccessibleDataLakes(['other'], lakes)).toEqual([]);
  });

  it('an entitlement-only lake is NOT public — it is gated by the key', () => {
    const lakes = [lake({ id: 'ent', requiredEntitlement: 'product:pro' })];
    // No keys -> excluded (the critical not-public case).
    expect(getAccessibleDataLakes(['anything'], lakes, [])).toEqual([]);
    expect(getAccessibleDataLakes(['anything'], lakes)).toEqual([]); // undefined keys, no throw
    // Holding the key -> granted.
    expect(getAccessibleDataLakes([], lakes, ['product:pro']).map(l => l.id)).toEqual(['ent']);
  });

  it('a both-fields lake (medlib shape) grants via EITHER the tag OR the entitlement key', () => {
    const lakes = [lake({ id: 'medlib', requiredUserTag: 'medlib', requiredEntitlement: 'medlib:pro' })];
    // Comp-tag holder, no subscription -> matches via tag.
    expect(getAccessibleDataLakes(['medlib'], lakes, []).map(l => l.id)).toEqual(['medlib']);
    // Tag-less subscriber -> matches via entitlement key.
    expect(getAccessibleDataLakes([], lakes, ['medlib:pro']).map(l => l.id)).toEqual(['medlib']);
    // Neither -> denied.
    expect(getAccessibleDataLakes(['unrelated'], lakes, ['unrelated:key'])).toEqual([]);
  });

  it('normalizes entitlement keys + requiredEntitlement on both sides (case/whitespace insensitive)', () => {
    const lakes = [lake({ id: 'ent', requiredEntitlement: 'Product:PRO' })];
    expect(getAccessibleDataLakes([], lakes, ['  product:pro  ']).map(l => l.id)).toEqual(['ent']);
  });

  it('getDataLakeTags forwards entitlementKeys (tags + prefixes stay consistent)', () => {
    const lakes = [lake({ id: 'medlib', requiredEntitlement: 'medlib:pro', datalakeTag: 'datalake:medlib' })];
    expect(getDataLakeTags([], lakes, ['medlib:pro'])).toEqual(['datalake:medlib']);
    expect(getDataLakeTags([], lakes, [])).toEqual([]);
  });

  it('regression: the hardcoded DATA_LAKES (Opti) are unaffected by the entitlement arm', () => {
    // No dynamicDataLakes -> operates on the real DATA_LAKES constant. An Opti tag-holder
    // still gets the opti lake even with empty entitlementKeys (the new hasRequirement
    // branch must not drop tag-only lakes), and a non-Opti user gets neither.
    expect(
      getAccessibleDataLakes(['Opti'], undefined, [])
        .map(l => l.id)
        .sort()
    ).toEqual(['opti-knowledge']);
    expect(
      getAccessibleDataLakes(['Opti'])
        .map(l => l.id)
        .sort()
    ).toEqual(['opti-knowledge']);
    expect(
      getAccessibleDataLakes([], undefined, ['anything:pro']).filter(l => DATA_LAKES.some(d => d.id === l.id))
    ).toEqual([]);
  });
});

describe('curated opti-knowledge lake access', () => {
  const curated = (tags: string[], keys: string[]) =>
    getAccessibleDataLakes(tags, undefined, keys).some(l => l.id === 'opti-knowledge');

  it('is keyed on the product-neutral entitlement', () => {
    expect(DATA_LAKES.find(l => l.id === 'opti-knowledge')?.requiredEntitlement).toBe('opti-knowledge:read');
  });

  it('grants the neutral key without the tag', () => {
    expect(curated([], ['opti-knowledge:read'])).toBe(true);
  });

  it('grants the Opti tag without any key', () => {
    expect(curated(['Opti'], [])).toBe(true);
  });

  it('denies a user with neither the tag nor the key', () => {
    expect(curated(['unrelated'], ['unrelated:read'])).toBe(false);
  });

  it('denies a product key that only implies the neutral key upstream', () => {
    expect(curated([], ['example:pro'])).toBe(false);
  });
});

describe('lakeMatchesAccess — the one shared any-of predicate (list + canAccessLake + findAccessible)', () => {
  // Inputs are PRE-NORMALIZED (tags lowercased; keys via normalizeEntitlementKey) by callers.
  it('a lake with no requirement matches anyone', () => {
    expect(lakeMatchesAccess({}, [], [])).toBe(true);
  });

  it('matches via the required tag', () => {
    expect(lakeMatchesAccess({ requiredUserTag: 'Opti' }, ['opti'], [])).toBe(true);
    expect(lakeMatchesAccess({ requiredUserTag: 'Opti' }, ['other'], [])).toBe(false);
  });

  it('matches via the required entitlement key', () => {
    expect(lakeMatchesAccess({ requiredEntitlement: 'product:pro' }, [], ['product:pro'])).toBe(true);
    expect(lakeMatchesAccess({ requiredEntitlement: 'product:pro' }, [], ['other:pro'])).toBe(false);
  });

  it('any-of: a both-fields lake matches if EITHER the tag OR the key is held', () => {
    const l = { requiredUserTag: 'medlib', requiredEntitlement: 'medlib:pro' };
    expect(lakeMatchesAccess(l, ['medlib'], [])).toBe(true); // tag only
    expect(lakeMatchesAccess(l, [], ['medlib:pro'])).toBe(true); // key only
    expect(lakeMatchesAccess(l, [], [])).toBe(false); // neither
  });

  it('an entitlement-only lake is NOT public (no key held → denied)', () => {
    expect(lakeMatchesAccess({ requiredEntitlement: 'product:pro' }, ['anything'], [])).toBe(false);
  });
});

describe('toDataLakeConfig', () => {
  it('carries requiredEntitlement through the projection', () => {
    const config = toDataLakeConfig({
      id: 'l',
      slug: 'l',
      name: 'L',
      requiredUserTag: 'tag',
      requiredEntitlement: 'product:pro',
      fileTagPrefix: 'l:',
      datalakeTag: 'datalake:l',
    });
    expect(config.requiredEntitlement).toBe('product:pro');
    expect(config.requiredUserTag).toBe('tag');
  });

  // The projection dropped `slug`, so the lake list returned lakes without a slug - and the
  // wizard carries whatever the list gave it into the lake it is adding files to.
  it('carries slug through the projection (clients read it off a lake they hold)', () => {
    const config = toDataLakeConfig({
      id: 'lake1',
      slug: 'acme-robotics-kb',
      name: 'Acme',
      fileTagPrefix: 'acme:',
      datalakeTag: 'datalake:acme-robotics-kb',
    });
    expect(config.slug).toBe('acme-robotics-kb');
  });

  it('carries description through the projection (so the list endpoint round-trips it to the Settings form)', () => {
    const config = toDataLakeConfig({
      id: 'l',
      slug: 'l',
      name: 'L',
      fileTagPrefix: 'l:',
      datalakeTag: 'datalake:l',
      description: 'A lake of things',
    });
    expect(config.description).toBe('A lake of things');
  });

  it('leaves description undefined when the source has none', () => {
    const config = toDataLakeConfig({
      id: 'l',
      slug: 'l',
      name: 'L',
      fileTagPrefix: 'l:',
      datalakeTag: 'datalake:l',
    });
    expect(config.description).toBeUndefined();
  });

  // The invariant behind ManageableDataLakeConfig: this projection has no actor, so it must
  // never carry an editor-only field. Every actor-less consumer (access filters, tag lookups,
  // the static registry) goes through here, and systemPrompt is readable by a lake's editors
  // only - it enters a response solely via the manage-gated list projection.
  it('never carries systemPrompt, even when the source document has one', () => {
    const config = toDataLakeConfig({
      id: 'l',
      slug: 'l',
      name: 'L',
      fileTagPrefix: 'l:',
      datalakeTag: 'datalake:l',
      systemPrompt: 'Only cite peer-reviewed sources.',
    } as Parameters<typeof toDataLakeConfig>[0]);
    expect('systemPrompt' in config).toBe(false);
  });
});

describe('normalizeEntitlementKey', () => {
  it('trims and lowercases', () => {
    expect(normalizeEntitlementKey('  MedLib:Pro ')).toBe('medlib:pro');
  });
});

describe('normalizeTagPrefix', () => {
  it('returns the trimmed prefix when it ends with a colon', () => {
    expect(normalizeTagPrefix('acme:')).toBe('acme:');
    expect(normalizeTagPrefix('  acme:  ')).toBe('acme:');
  });

  // Read scoping and the removal write path share this, so anything rejected here is a
  // prefix no query matches AND no removal clears.
  it.each([
    ['', 'empty would match every tag'],
    ['   ', 'whitespace-only collapses to empty'],
    ['acme', 'no trailing colon would match unrelated tags like acmex:'],
    [undefined, 'absent'],
    [null, 'null'],
  ])('rejects %o (%s)', prefix => {
    expect(normalizeTagPrefix(prefix as string | undefined | null)).toBeNull();
  });
});

describe('isReservedTagPrefix', () => {
  it.each(['datalake:', 'datalake:x:', '  datalake:'])('flags %o as reserved', prefix => {
    expect(isReservedTagPrefix(prefix)).toBe(true);
  });

  it.each(['acme:', 'opti:', 'data:', undefined, null])('allows %o', prefix => {
    expect(isReservedTagPrefix(prefix as string | undefined | null)).toBe(false);
  });
});

describe('effectiveTagPrefixArm - the one decision the filter and its disclosure share', () => {
  it('returns the normalized prefix for an owned scope with a creator', () => {
    expect(effectiveTagPrefixArm({ kind: 'owned', fileTagPrefix: ' acme: ', creatorUserId: 'u1' })).toBe('acme:');
  });

  it('drops the arm for an owned scope with no creator to anchor to', () => {
    // The reachable case, and the one that made a registry lake's report lie: a hardcoded lake's
    // synthetic document carries createdByUserId '', so an `owned` scope fails closed to meta-tag
    // only - while a disclosure read off the lake document still named the prefix.
    expect(effectiveTagPrefixArm({ kind: 'owned', fileTagPrefix: 'acme:', creatorUserId: '' })).toBeNull();
    expect(effectiveTagPrefixArm({ kind: 'owned', fileTagPrefix: 'acme:', creatorUserId: null })).toBeNull();
    expect(effectiveTagPrefixArm({ kind: 'owned', fileTagPrefix: 'acme:' })).toBeNull();
  });

  it('keeps the arm for a registry scope, which needs no anchor', () => {
    // A registry prefix is compile-time config, so its arm is open by design.
    expect(effectiveTagPrefixArm({ kind: 'registry', fileTagPrefix: 'opti:' })).toBe('opti:');
  });

  it('fails closed on a scope that names no kind at all', () => {
    // Caught by fabFileSearchQuery's own test, which builds a scope literal without `kind`. Testing
    // "is owned" rather than "is not registry" let such a scope keep an UNANCHORED prefix arm, which
    // widens the predicate to every file carrying the prefix whoever owns it - on a path that also
    // drives permanent deletion. Pinned here so the helper carries its own guard.
    expect(effectiveTagPrefixArm({ fileTagPrefix: 'orphan:', creatorUserId: '' } as never)).toBeNull();
    expect(effectiveTagPrefixArm({ fileTagPrefix: 'orphan:' } as never)).toBeNull();
    // A creator still anchors it, kind or no kind.
    expect(effectiveTagPrefixArm({ fileTagPrefix: 'orphan:', creatorUserId: 'u1' } as never)).toBe('orphan:');
  });

  it('drops an unusable or reserved-namespace prefix for either kind', () => {
    for (const kind of ['owned', 'registry'] as const) {
      expect(effectiveTagPrefixArm({ kind, fileTagPrefix: 'datalake:', creatorUserId: 'u1' })).toBeNull();
      expect(effectiveTagPrefixArm({ kind, fileTagPrefix: 'no-colon', creatorUserId: 'u1' })).toBeNull();
      expect(effectiveTagPrefixArm({ kind, fileTagPrefix: '  ', creatorUserId: 'u1' })).toBeNull();
      expect(effectiveTagPrefixArm({ kind, fileTagPrefix: null, creatorUserId: 'u1' })).toBeNull();
    }
  });
});

describe('tagPrefixesOverlap', () => {
  it.each([
    ['identical prefixes', 'acme:', 'acme:'],
    ['padded values', '  acme:  ', 'acme:'],
    ['a nested prefix', 'docs:legal:', 'docs:'],
    ['a nested prefix the other way round', 'docs:', 'docs:legal:'],
  ])('reports %s as overlapping', (_label, a, b) => {
    expect(tagPrefixesOverlap(a, b)).toBe(true);
  });

  it.each([
    ['unrelated prefixes', 'globex:', 'acme:'],
    ['a shared word that is not a prefix boundary', 'acme-docs:', 'acme:x:'],
    // The predicate builds an unflagged ^regex, so these two cannot reach each other's tags.
    ['prefixes differing only in case', 'ACME:', 'acme:'],
  ])('reports %s as safe', (_label, a, b) => {
    expect(tagPrefixesOverlap(a, b)).toBe(false);
  });

  it.each([
    ['empty', '', 'acme:'],
    ['whitespace only', '   ', 'acme:'],
    ['missing the trailing colon', 'acme', 'acme:'],
    ['null', null, 'acme:'],
    ['undefined', undefined, 'acme:'],
  ])('never overlaps when one side is %s, since no query arm is built from it', (_label, a, b) => {
    expect(tagPrefixesOverlap(a, b)).toBe(false);
    expect(tagPrefixesOverlap(b, a)).toBe(false);
  });
});

describe('satisfiesTagPrefix', () => {
  it.each([
    ['a plain content tag', ['acme:legal']],
    ['a nested content tag', ['acme:legal:2024']],
    ['one satisfying tag among several', ['important', 'globex:x', 'acme:legal']],
    // The suffix is any non-empty string, including one that starts with a separator.
    ['a tag whose suffix begins with a colon', ['acme::odd']],
  ])('is satisfied by %s', (_label, tags) => {
    expect(satisfiesTagPrefix(tags, 'acme:')).toBe(true);
  });

  it.each([
    ['no tags at all', []],
    ['only tags outside the prefix', ['important', 'globex:legal']],
    // Renders as an unlabeled row in the tag tree, so it is not a category to navigate to.
    ['a bare prefix with no suffix', ['acme:']],
    // The read arms build an unflagged ^regex, so this file is still uncategorized to them.
    ['a differently-cased prefix', ['ACME:legal']],
    ['a prefix that is only a substring', ['not-acme:legal']],
  ])('is not satisfied by %s', (_label, tags) => {
    expect(satisfiesTagPrefix(tags, 'acme:')).toBe(false);
  });

  it('never counts a membership meta-tag as content, whatever its case', () => {
    // The tag counters exclude `datalake:*` from the tree, so a meta-tag leaves the file
    // uncategorized even when the lake prefix would otherwise match it.
    expect(satisfiesTagPrefix(['datalake:acme'], 'datalake:')).toBe(false);
    expect(satisfiesTagPrefix(['DataLake:acme'], 'DataLake:')).toBe(false);
  });

  it('ignores malformed entries rather than throwing', () => {
    expect(satisfiesTagPrefix([null, undefined, 42, { name: 'acme:legal' }], 'acme:')).toBe(false);
    expect(satisfiesTagPrefix([null, 'acme:legal'], 'acme:')).toBe(true);
  });
});

describe('getFileMembershipArm', () => {
  const scope = {
    kind: 'owned' as const,
    datalakeTag: 'datalake:acme',
    fileTagPrefix: 'acme:',
    creatorUserId: 'creator-1',
  };

  it('is "meta" for a file carrying only the membership tag', () => {
    const file = { userId: 'creator-1', tags: [{ name: 'datalake:acme' }] };
    expect(getFileMembershipArm(file, scope)).toBe('meta');
  });

  it('is "prefix" for a creator-owned file carrying only a content-prefix tag', () => {
    const file = { userId: 'creator-1', tags: [{ name: 'acme:legal' }] };
    expect(getFileMembershipArm(file, scope)).toBe('prefix');
  });

  it('is "both" when a file carries the meta-tag and a content-prefix tag', () => {
    const file = { userId: 'creator-1', tags: [{ name: 'datalake:acme' }, { name: 'acme:legal' }] };
    expect(getFileMembershipArm(file, scope)).toBe('both');
  });

  it('ignores the prefix arm on a file owned by someone else - not membership, matching buildDataLakeMembershipFilter', () => {
    const file = { userId: 'someone-else', tags: [{ name: 'acme:legal' }] };
    expect(getFileMembershipArm(file, scope)).toBe(null);
  });

  it('is null for a file with neither signal', () => {
    const file = { userId: 'creator-1', tags: [{ name: 'unrelated' }] };
    expect(getFileMembershipArm(file, scope)).toBe(null);
  });

  it('is null (never "prefix") when an owned scope has no creator to anchor the prefix arm to', () => {
    const file = { userId: 'creator-1', tags: [{ name: 'acme:legal' }] };
    expect(getFileMembershipArm(file, { ...scope, creatorUserId: undefined })).toBe(null);
  });

  it('is "prefix" for a registry lake regardless of file ownership - no ownership conjunct', () => {
    const registryScope = { kind: 'registry' as const, datalakeTag: 'datalake:public-docs', fileTagPrefix: 'docs:' };
    const file = { userId: 'someone-else', tags: [{ name: 'docs:legal' }] };
    expect(getFileMembershipArm(file, registryScope)).toBe('prefix');
  });

  it('is "both" for a registry lake when a file carries the meta-tag and a content-prefix tag', () => {
    const registryScope = { kind: 'registry' as const, datalakeTag: 'datalake:public-docs', fileTagPrefix: 'docs:' };
    const file = { userId: 'someone-else', tags: [{ name: 'datalake:public-docs' }, { name: 'docs:legal' }] };
    expect(getFileMembershipArm(file, registryScope)).toBe('both');
  });
});

describe('hasBlankTagPrefixSegment', () => {
  it.each(['::', 'a::', ':a:', 'a::b:', 'a: :', ' :'])('flags an empty or whitespace segment (%s)', prefix => {
    expect(hasBlankTagPrefixSegment(prefix)).toBe(true);
  });

  // trim() strips WhiteSpace but not Cf format characters - these render as the same
  // blank tree node, so the check requires ink instead. U+FEFF (BOM) is Cf too.
  it.each(['a:\u200b:', 'a:\u2060:', 'a:\ufeff:'])('flags a zero-width segment (%s)', prefix => {
    expect(hasBlankTagPrefixSegment(prefix)).toBe(true);
  });

  // Not every blank-renderer is whitespace or Cf: Hangul/halfwidth fillers are letters (Lo),
  // braille blank is a symbol (So), BEL is a control outside \s. All must count as blank.
  it.each(['a:\u3164:', 'a:\uffa0:', 'a:\u2800:', 'a:\u115f:', 'a:\u0007:'])(
    'flags an invisible-ink segment (%s)',
    prefix => {
      expect(hasBlankTagPrefixSegment(prefix)).toBe(true);
    }
  );

  it('accepts ordinary single- and multi-segment prefixes', () => {
    expect(hasBlankTagPrefixSegment('acme:')).toBe(false);
    expect(hasBlankTagPrefixSegment('acme:legal:')).toBe(false);
  });

  // Pins that the rule is "has ink", not an ASCII allowlist: real scripts and punctuation
  // are valid segments, guarding against a future "fix" that would reject non-Latin users.
  it('accepts non-Latin and punctuation-bearing segments', () => {
    expect(hasBlankTagPrefixSegment('\u0444\u0430\u0439\u043b\u044b:')).toBe(false);
    expect(hasBlankTagPrefixSegment('\u6587\u4ef6:')).toBe(false);
    expect(hasBlankTagPrefixSegment('r&d:')).toBe(false);
  });

  // A colon-less value must not manufacture a phantom blank segment out of its last
  // character - the trailing-colon rule is a separate check with its own message.
  it('does not flag a colon-less prefix', () => {
    expect(hasBlankTagPrefixSegment('a:b')).toBe(false);
    expect(hasBlankTagPrefixSegment('acme')).toBe(false);
  });
});

describe('submittedTagPrefix', () => {
  it('closes a colon-less value the way the create request will', () => {
    expect(submittedTagPrefix('acme')).toBe('acme:');
    expect(submittedTagPrefix('acme:')).toBe('acme:');
  });

  it('trims first, so edge whitespace never becomes part of the value or its length', () => {
    expect(submittedTagPrefix('  acme  ')).toBe('acme:');
    expect(submittedTagPrefix('  acme:  ')).toBe('acme:');
  });

  // Returning ":" for an untouched field would manufacture a blank-segment complaint before
  // the user has typed anything.
  it('leaves an empty value empty', () => {
    expect(submittedTagPrefix('')).toBe('');
    expect(submittedTagPrefix('   ')).toBe('');
    expect(submittedTagPrefix(undefined)).toBe('');
    expect(submittedTagPrefix(null)).toBe('');
  });
});

describe('tagPrefixIssue - length', () => {
  // The reported failure: a long lake name derived a 45-char prefix that nothing client-side
  // bounded, so the create 422'd with the form showing no reason.
  it('reports a prefix past the max, naming the limit and the actual length', () => {
    const issue = tagPrefixIssue('triage-router-dry-run-test-ken-delete-after:');
    expect(issue).toContain('30 characters or fewer');
    expect(issue).toContain('44');
  });

  it('accepts a prefix exactly at the max and rejects one character more', () => {
    const atMax = `${'a'.repeat(MAX_TAG_PREFIX_LENGTH - 1)}:`;
    expect(atMax).toHaveLength(MAX_TAG_PREFIX_LENGTH);
    expect(tagPrefixIssue(atMax)).toBeNull();
    expect(tagPrefixIssue(`a${atMax}`)).toMatch(/30 characters or fewer/);
  });

  // The schema .trim()s before sizing, so edge whitespace must not count here either or the
  // two rules disagree for a value sitting exactly on the boundary.
  it('measures the trimmed value, like the schema does', () => {
    const atMax = `${'a'.repeat(MAX_TAG_PREFIX_LENGTH - 1)}:`;
    // Raw, this is 34 chars and its trailing spaces read as a blank ":" segment; trimmed it is
    // exactly what the server stores. Both false alarms are what trimming here avoids.
    expect(tagPrefixIssue(`  ${atMax}  `)).toBeNull();
  });

  // The submitted value carries a trailing ":" the wizard appends, so a field holding exactly
  // MAX colon-less characters is MAX+1 on arrival - sizing the field passed it and the server
  // then refused it, which is the whole failure this rule exists to prevent.
  it('counts the trailing ":" the request will add to a colon-less prefix', () => {
    expect(tagPrefixIssue('a'.repeat(MAX_TAG_PREFIX_LENGTH))).toMatch(/30 characters or fewer/);
    expect(tagPrefixIssue('a'.repeat(MAX_TAG_PREFIX_LENGTH - 1))).toBeNull();
  });

  // Length is a .min/.max check and runs BEFORE the schema's refines, so a value that trips
  // both must read as too long on this side too.
  it('names the length before a blank segment or the reserved namespace', () => {
    expect(tagPrefixIssue(`datalake:${'a'.repeat(MAX_TAG_PREFIX_LENGTH)}::`)).toMatch(/30 characters or fewer/);
  });
});

describe('tagPrefixIssue - blank segments', () => {
  it('reports a blank segment as user-facing copy', () => {
    expect(tagPrefixIssue('legal::')).toMatch(/visible character/);
    expect(tagPrefixIssue('legal: :')).toMatch(/visible character/);
  });

  it('stays quiet for a healthy prefix and still reports the other two cases', () => {
    expect(tagPrefixIssue('legal:')).toBeNull();
    expect(tagPrefixIssue('datalake:')).toMatch(/reserved/);
    expect(tagPrefixIssue('legal:', { name: 'Docs', fileTagPrefix: 'legal:' })).toMatch(/overlaps/);
  });

  // Precedence matches the schema's refine order, so the wizard and a server 400 name
  // the same culprit for an input that trips both rules.
  it('names the blank segment before the reserved namespace for "datalake::"', () => {
    expect(tagPrefixIssue('datalake::')).toMatch(/visible character/);
  });
});

// These three are the SINGLE copy of a rule CreateDataLakeRequestInput enforces and the wizard
// produces against, so pin the literals here: a change to any of them is a change to what the
// create endpoint accepts, and must be a deliberate edit to this test rather than a silent drift.
describe('data lake slug bounds', () => {
  it('holds the bounds the create schema enforces', () => {
    expect(MIN_DATA_LAKE_SLUG_LENGTH).toBe(2);
    expect(MAX_DATA_LAKE_SLUG_LENGTH).toBe(60);
  });

  it('accepts a lowercase alphanumeric slug with interior hyphens', () => {
    expect('my-data-lake').toMatch(DATA_LAKE_SLUG_REGEX);
    expect('ab').toMatch(DATA_LAKE_SLUG_REGEX);
    expect('a1').toMatch(DATA_LAKE_SLUG_REGEX);
  });

  it('rejects edge hyphens, uppercase, and other separators', () => {
    for (const bad of ['-lake', 'lake-', 'My-Lake', 'my_lake', 'my lake', 'my.lake']) {
      expect(bad).not.toMatch(DATA_LAKE_SLUG_REGEX);
    }
  });

  // The pattern needs a leading AND a trailing alphanumeric in SEPARATE positions, so it
  // already refuses a 1-char slug - the schema's minimum is belt-and-braces there. The client
  // is why the minimum still has to be shared: isValidDataLakeSlug gates on LENGTH alone
  // (slugifyDataLakeName's output satisfies the pattern by construction), so length is the
  // only rule the wizard actually applies.
  it('refuses a single character on its own, matching MIN_DATA_LAKE_SLUG_LENGTH', () => {
    expect('a').not.toMatch(DATA_LAKE_SLUG_REGEX);
    expect('a'.length).toBeLessThan(MIN_DATA_LAKE_SLUG_LENGTH);
    expect('ab'.length).toBe(MIN_DATA_LAKE_SLUG_LENGTH);
  });
});
