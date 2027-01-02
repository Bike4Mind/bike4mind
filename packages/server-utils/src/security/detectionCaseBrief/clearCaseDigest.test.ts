import { describe, expect, it, vi } from 'vitest';
import type { DetectionCaseAccount, DetectionCaseBrief, ShadowDetectionItem } from '@bike4mind/common';
import { buildDetectionCaseBrief, type CaseBriefOptions } from './caseBrief';
import { buildClearCaseDigest, CLEAR_CASE_DIGEST_MAX_LINES, type ClearCaseDigestInput } from './clearCaseDigest';
import type { UnreviewedCase } from './unreviewedCaseBriefs';

vi.mock('@bike4mind/database', () => ({ shadowDetectionRepository: {} }));
vi.mock('./loadCaseBriefs', () => ({ loadCaseBriefs: vi.fn() }));

const APP = 'https://app.example.test';

const detection = (id: string, userIds: string[]): ShadowDetectionItem => ({
  id,
  detector: 'accountCampaign',
  policyVersion: 1,
  wouldAction: 'contain',
  summary: 'linked accounts',
  userIds,
  network: null,
  signals: [],
  windowMinutes: null,
  group: null,
  payment: null,
  detectedAt: new Date('2026-12-02T10:00:00Z'),
  verdict: null,
  verdicts: [],
  revision: 0,
});

const base = { reasons: [], members: [] };
const abuse = (headline: string): DetectionCaseBrief => ({
  ...base,
  headline,
  conclusion: 'likely_abuse',
  recommendedVerdict: 'confirmed_abuse',
  recommendedAction: { kind: 'none' },
  excludedFromAction: [],
});
const needsReview: DetectionCaseBrief = {
  ...base,
  headline: 'One account; needs a look',
  conclusion: 'needs_review',
  recommendedVerdict: null,
  recommendedAction: { kind: 'none' },
};
const legitimate: DetectionCaseBrief = {
  ...base,
  headline: 'Distinct names, no farming markers, little spend',
  conclusion: 'likely_legitimate',
  recommendedVerdict: 'legitimate_human',
  recommendedAction: { kind: 'none' },
};

const account = (userId: string, maskedEmail: string | null): DetectionCaseAccount => ({
  userId,
  status: 'active',
  maskedEmail,
  username: null,
  signedUpAt: null,
  spent30d: 0,
  grantCredits: null,
  balance: null,
  activeApiKeys: 0,
  shape: {
    randomPlusTag: false,
    dottedGmail: false,
    disposableDomain: false,
    aliasDomain: false,
    generatedLocalPart: false,
    keyboardMashUsername: false,
  },
});

const entry = (id: string, brief: DetectionCaseBrief, userIds: string[] = [`u-${id}`]): UnreviewedCase => ({
  item: detection(id, userIds),
  brief,
});

const input = (cases: UnreviewedCase[], overrides: Partial<ClearCaseDigestInput> = {}): ClearCaseDigestInput => ({
  cases,
  accounts: new Map(
    cases.flatMap(({ item }) => item.userIds.map(id => [id, account(id, `${id.slice(-2)}***@example.test`)] as const))
  ),
  spendingDetectionIds: new Set(),
  truncated: false,
  largerCasesReadFailed: false,
  windowHours: 24,
  stillActiveCount: 0,
  spendingNow: { accounts: 0, credits: 0, truncated: false },
  toAppUrl: path => `${APP}${path}`,
  ...overrides,
});

describe('buildClearCaseDigest', () => {
  it('is null when no case concludes likely_abuse, so a quiet day posts nothing', () => {
    expect(buildClearCaseDigest(input([entry('a', needsReview), entry('b', legitimate)]))).toBeNull();
    expect(buildClearCaseDigest(input([]))).toBeNull();
  });

  it('lists each clear case with its headline, masked emails and a Detections link, and counts the rest', () => {
    const text = buildClearCaseDigest(
      input([
        entry('a', abuse('2 accounts on one device; dotted gmail'), ['u-a1', 'u-a2']),
        entry('b', needsReview),
        entry('c', needsReview),
        entry('d', legitimate),
      ])
    );

    expect(text).toBe(
      [
        '*Detections: 1 likely-abuse case to review* (last 24h)',
        `- <${APP}/admin?tab=shadow-detections&detectionDetector=accountCampaign|accountCampaign>: ` +
          '2 accounts on one device; dotted gmail (`a1***@example.test`, `a2***@example.test`)',
        'Other ungraded detections: 2 need review, 1 look legitimate.',
        `<${APP}/admin?tab=shadow-detections|Open Detections>`,
      ].join('\n')
    );
  });

  it('counts a detection that is only part of a larger case, without listing it', () => {
    const part: DetectionCaseBrief = {
      ...abuse('Part of a 20-account case'),
      reasons: [
        { key: 'part_of_larger_case', text: 'This account is in a 20-account case that reads as likely abuse' },
      ],
    };

    expect(buildClearCaseDigest(input([entry('a', part)]))).toBeNull();
    const text = buildClearCaseDigest(input([entry('a', part), entry('b', abuse('linked'))]))!;
    expect(text).toContain('1 likely-abuse case to review');
    expect(text).not.toContain('Part of a');
    expect(text).toContain('Other ungraded detections: 1 part of a larger case.');
  });

  it.each([
    ['needs review on its own', null, '1 need review'],
    ['is part of a larger case', { accounts: 20 }, '1 part of a larger case'],
  ] satisfies [string, CaseBriefOptions['largerCase'], string][])(
    'counts a fast-key detection, which names one account, without listing it when it %s',
    (_name, largerCase, counted) => {
      const brief = buildDetectionCaseBrief(
        [
          {
            account: account('u-key', 'k***@example.test'),
            role: 'named',
            displayName: null,
            emailDomain: 'example.test',
            deviceKeys: [],
            signupIp: null,
            signupAsn: null,
            hostingNetwork: null,
            campaign: null,
          },
        ],
        { isCommonDevice: () => false, largerCase }
      );
      const key = entry('key', brief);
      const fastKey = { ...key, item: { ...key.item, detector: 'fastKeyFarming' as const } };

      expect(buildClearCaseDigest(input([fastKey]))).toBeNull();
      const text = buildClearCaseDigest(input([fastKey, entry('b', abuse('linked'))]))!;
      expect(text).toContain('1 likely-abuse case to review');
      expect(text).not.toContain('fastKeyFarming');
      expect(text).toContain(`Other ungraded detections: ${counted}.`);
    }
  );

  it('lists the cases still spending first, and the rest in the order given', () => {
    const cases = ['a', 'b', 'c'].map(id => entry(id, abuse(`case ${id}`)));
    const text = buildClearCaseDigest(input(cases, { spendingDetectionIds: new Set(['c']) }))!;

    expect([...text.matchAll(/: case (\w+)/g)].map(match => match[1])).toEqual(['c', 'a', 'b']);
  });

  it('says when larger cases could not be checked, only beside the counts it affects', () => {
    const caveat = 'Larger cases could not be checked';
    const failed = { largerCasesReadFailed: true };

    expect(buildClearCaseDigest(input([entry('a', abuse('linked')), entry('b', needsReview)], failed))).toContain(
      `Other ungraded detections: 1 need review. ${caveat}, so some may be part of one.`
    );
    expect(buildClearCaseDigest(input([entry('a', abuse('linked'))], failed))).not.toContain(caveat);
  });

  it('adds a linked count of the accounts still active in confirmed cases', () => {
    const text = buildClearCaseDigest(input([entry('a', abuse('linked'))], { stillActiveCount: 3 }))!;

    expect(text.split('\n')).toContain(
      `<${APP}/admin?tab=shadow-detections|3 accounts in confirmed abuse cases are still active>`
    );
  });

  it('posts for still-active accounts alone, without claiming cases to review', () => {
    const text = buildClearCaseDigest(input([entry('b', needsReview)], { stillActiveCount: 1 }))!;

    expect(text).toContain('1 account in a confirmed abuse case is still active');
    expect(text).not.toContain('to review*');
  });

  it('adds a line for accounts on unreviewed detections still being charged, and posts for it alone', () => {
    const text = buildClearCaseDigest(
      input([entry('b', needsReview)], { spendingNow: { accounts: 2, credits: 1623.4, truncated: false } })
    )!;

    expect(text.split('\n')).toContain(
      'Still spending: 2 accounts on unreviewed detections spent 1,623 credits since detection (last 24h).'
    );
    expect(text).not.toContain('to review*');
  });

  it('describes fractional spend and discloses a partial detection list', () => {
    const text = buildClearCaseDigest(input([], { spendingNow: { accounts: 1, credits: 0.25, truncated: true } }));

    expect(text).toContain('spent less than 1 credit since detection');
    expect(text).toContain('Spending totals cover the newest unreviewed detections only.');
  });

  it('never carries an unmasked address or account detail beyond the masked email', () => {
    const text = buildClearCaseDigest(input([entry('a', abuse('2 accounts on one device'), ['u-a1'])]))!;

    expect(text).not.toMatch(/u-a1/);
    expect(text).toContain('`a1***@example.test`');
  });

  it('shows at most three emails per case', () => {
    const ids = ['u-01', 'u-02', 'u-03', 'u-04', 'u-05'];

    const text = buildClearCaseDigest(input([entry('a', abuse('5 accounts on one device'), ids)]))!;

    expect(text).toContain('(`01***@example.test`, `02***@example.test`, `03***@example.test` +2)');
  });

  it('code-formats a masked email and escapes Slack control characters inside it', () => {
    const text = buildClearCaseDigest(
      input([entry('a', abuse('linked'), ['u-a1'])], {
        accounts: new Map([['u-a1', account('u-a1', 'a`b***@<!channel>')]]),
      })
    )!;

    expect(text).toContain('(`ab***@&lt;!channel&gt;`)');
    expect(text).not.toContain('<!channel>');
  });

  it('caps the case lines and says how many more there are', () => {
    const cases = Array.from({ length: CLEAR_CASE_DIGEST_MAX_LINES + 4 }, (_, index) =>
      entry(String(index), abuse('linked'))
    );

    const lines = buildClearCaseDigest(input(cases))!.split('\n');

    expect(lines[0]).toContain(`${CLEAR_CASE_DIGEST_MAX_LINES + 4} likely-abuse cases`);
    expect(lines.filter(line => line.includes('|accountCampaign>'))).toHaveLength(CLEAR_CASE_DIGEST_MAX_LINES);
    expect(lines).toContain('- ...and 4 more');
  });

  it('escapes Slack control characters so a headline cannot forge a link', () => {
    const text = buildClearCaseDigest(input([entry('a', abuse('<https://evil.test|click> & more'))]))!;

    expect(text).toContain('&lt;https://evil.test|click&gt; &amp; more');
    expect(text).not.toContain('<https://evil.test');
  });

  it('drops the links when the app URL is unknown and notes a truncated read', () => {
    const text = buildClearCaseDigest(input([entry('a', abuse('linked'))], { toAppUrl: () => null, truncated: true }))!;

    expect(text).not.toContain('<');
    expect(text).toContain('- accountCampaign: linked');
    expect(text).toContain('More detections were recorded than one digest reads');
  });
});
