import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('sst', () => ({ Resource: {} }));
vi.mock('./relayDb', () => ({ connectRelayDb: vi.fn() }));
vi.mock('@bike4mind/database', () => ({
  loadKeyringInBackground: vi.fn(),
  userRepository: {},
  User: { collection: { name: 'users' } },
  UserApiKey: {},
}));
vi.mock('@bike4mind/server-utils/admin/aiAdvisory/aiAbuseAdvisories', () => ({ listAiAbuseAdvisories: vi.fn() }));

import { Logger } from '@bike4mind/observability';
import {
  ACCOUNT_LIMIT,
  ACCOUNTS_READ_MAX,
  SECTION_TITLE,
  censusWindow,
  formatNewAccountKeys,
  formatSharedTraits,
  newAccountKeysSection,
  type AiFlags,
  type NewKeyAccount,
} from './newAccountKeysDetail';
import type { CloudWatchAlarmPayload } from './cloudwatchAlarmTypes';

const alarm: CloudWatchAlarmPayload = {
  AlarmName: 'bike4mind-production-NewAccountApiKeys',
  NewStateValue: 'ALARM',
  OldStateValue: 'OK',
  NewStateReason:
    'Threshold Crossed: 1 datapoint [6.0 (02/01/26 01:05:00)] was greater than or equal to the threshold (5.0).',
  StateChangeTime: '2026-01-02T03:05:30.875+0000',
  Trigger: { Period: 3600, EvaluationPeriods: 1 },
};
const window = { since: new Date('2026-01-02T02:00:00Z'), until: new Date('2026-01-02T03:00:00Z') };
const noFlags: AiFlags = { userIds: new Set(), truncated: false };

let nextId = 0;
const account = (overrides: Partial<NewKeyAccount> = {}): NewKeyAccount => {
  const userId = (++nextId).toString(16).padStart(24, '0');
  return {
    userId,
    keys: 1,
    username: 'plainname',
    email: 'mailbox@gmail.com',
    createdAt: new Date('2026-01-02T02:20:00Z'),
    suspended: false,
    inRiskReview: false,
    signupIp: null,
    ...overrides,
  };
};

beforeEach(() => {
  nextId = 0;
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe('censusWindow', () => {
  it('is the clock hour that starts inside the evaluation window, not the window itself', () => {
    expect(censusWindow(alarm)).toEqual(window);
  });

  it('keeps a window that already starts on the hour', () => {
    const NewStateReason = alarm.NewStateReason?.replace('01:05:00', '02:00:00');
    expect(censusWindow({ ...alarm, NewStateReason })).toEqual(window);
  });

  it('falls back to the last closed hour when the reason has no usable datapoint', () => {
    expect(censusWindow({ ...alarm, NewStateReason: 'Unrecognized reason' })).toEqual(window);
    const NewStateReason = alarm.NewStateReason?.replace('01:05:00', '02:05:00');
    expect(censusWindow({ ...alarm, NewStateReason })).toEqual(window);
  });

  it('is undefined without a datapoint or a state change time', () => {
    expect(censusWindow({ ...alarm, NewStateReason: 'x', StateChangeTime: 'not a time' })).toBeUndefined();
  });
});

describe('formatSharedTraits', () => {
  it('names a domain, username pattern and network only when two accounts share them', () => {
    const lines = formatSharedTraits([
      account({ username: 'mira4821', email: 'a@farm.example.org', signupIp: '203.0.113.9' }),
      account({ username: 'mira7730', email: 'b@example.org', signupIp: '203.0.113.9' }),
      account({ username: 'somebody', email: 'c@solo.example', signupIp: '198.51.100.7' }),
    ]);
    expect(lines).toEqual([
      'Shared by 2 or more of them:',
      '- Email domain: `example.org` (2 accounts)',
      '- Username pattern: 2 accounts, such as `mira4821` and `mira7730`',
      '- Signup network: 2 accounts from one address',
    ]);
    expect(lines.join('\n')).not.toContain('203.0.113');
  });

  it('does not treat a public mail provider or an aged-out address as a shared trait', () => {
    expect(
      formatSharedTraits([
        account({ username: 'first', signupIp: '203.0.113.0' }),
        account({ username: 'second', signupIp: '203.0.113.0' }),
      ])
    ).toEqual(['No shared email domain, username pattern or signup network found.']);
  });
});

describe('formatNewAccountKeys', () => {
  it('counts suspended and flagged accounts and links each admin page', () => {
    const accounts = [
      account({ keys: 3, suspended: true, inRiskReview: true }),
      account({ keys: 2, inRiskReview: true }),
      account(),
    ];
    const flags = { userIds: new Set([accounts[0].userId, accounts[1].userId]), truncated: false };
    const text = formatNewAccountKeys(accounts, {
      window,
      flags,
      appUrl: 'https://app.example.com/',
      measuredKeys: 6,
    });
    expect(text).toContain('6 keys from 3 accounts, 02:00 to 03:00 UTC.');
    expect(text).toContain('Already suspended: 1. Not suspended: 2 (1 AI-flagged, 1 in signup risk review).');
    expect(text).toContain(
      `1. \`plainname\` 3 keys, 40 min old, \`gmail.com\`, suspended  <https://app.example.com/admin/users/${accounts[0].userId}|admin>`
    );
    expect(text).toContain('2 keys, 40 min old, `gmail.com`, AI-flagged, in risk review');
    expect(text).toContain(
      '<https://app.example.com/admin?tab=users&amp;keys=yes&amp;createdFrom=2026-01-01T02%3A00%3A00.000Z&amp;createdTo=2026-01-02T03%3A00%3A00.000Z|'
    );
    expect(text).not.toContain('The alarm measured');
    expect(text).not.toContain('@');
  });

  it('says so when the list no longer adds up to the measured count', () => {
    const text = formatNewAccountKeys([account()], { window, flags: noFlags, measuredKeys: 6 });
    expect(text).toContain('1 key from 1 account');
    expect(text).toContain('The alarm measured 6.');
    expect(formatNewAccountKeys([], { window, flags: null, measuredKeys: 6 })).toContain('0 keys from 0 accounts');
  });

  it('caps a large burst, says how many more there are and still counts everyone', () => {
    const accounts = Array.from({ length: 40 }, (_, i) => account({ email: `u${i}@example.org` }));
    const text = formatNewAccountKeys(accounts, { window, flags: noFlags });
    expect(text).toContain(`${ACCOUNT_LIMIT}. `);
    expect(text).not.toContain(`${ACCOUNT_LIMIT + 1}. `);
    expect(text).toContain(`and ${40 - ACCOUNT_LIMIT} more accounts`);
    expect(text).toContain('`example.org` (40 accounts)');
  });

  it('marks its counts as partial past the read cap', () => {
    const accounts = Array.from({ length: ACCOUNTS_READ_MAX + 1 }, () => account());
    const text = formatNewAccountKeys(accounts, { window, flags: noFlags, measuredKeys: 9_999 });
    expect(text).toContain(`More than ${ACCOUNTS_READ_MAX} accounts`);
    expect(text).toContain(`and at least ${ACCOUNTS_READ_MAX - ACCOUNT_LIMIT} more accounts`);
    expect(text).not.toContain('The alarm measured');
  });

  it('stays under the Slack section limit by dropping whole rows', () => {
    const accounts = Array.from({ length: 30 }, () =>
      account({ username: '&'.repeat(200), email: `x@${'&'.repeat(200)}.example`, inRiskReview: true })
    );
    const text = formatNewAccountKeys(accounts, { window, flags: noFlags, appUrl: 'https://app.example.com' });
    expect(text.length).toBeLessThanOrEqual(2_900);
    const shown = text.split('\n').filter(line => /^\d+\. /.test(line));
    expect(shown.length).toBeGreaterThan(0);
    for (const line of shown) expect(line.endsWith('|admin>')).toBe(true);
    expect(text).toContain(`and ${30 - shown.length} more accounts`);
  });

  it.each([
    ['jane.doe', 'jane.doe@example.org'],
    ['janedoe', 'Jane.Doe@example.org'],
    ['jane.doe-a1b2c3', 'jane.doe@example.org'],
    ['jane.doe 2', 'jane.doe@example.org'],
    ['jane.doe', 'jane.doe+tag@example.org'],
  ])('leaves the domain out of a row when %s would complete the address %s', (username, email) => {
    const text = formatNewAccountKeys([account({ username, email })], { window, flags: noFlags });
    expect(text).toContain(`1. \`${username}\` 1 key, 40 min old`);
    expect(text).not.toContain('example.org');
  });

  it('keeps an account holder from adding links, mentions or lines through their name', () => {
    const text = formatNewAccountKeys(
      [
        account({ username: '`<!channel>\n<https://x.example|y>`' }),
        account({ username: 'someone@example.org' }),
        account({ username: '\u200b' }),
      ],
      { window, flags: noFlags }
    );
    expect(text).not.toMatch(/<!|<https/);
    expect(text).toContain("1. `'&lt;!channel&gt; &lt;https://x.example|y&gt;'`");
    expect(text).toContain('2. `000000000000000000000002`');
    expect(text).toContain('3. `000000000000000000000003`');
    expect(text).not.toContain('someone@');
  });
});

describe('newAccountKeysSection', () => {
  it('looks up the census hour and compares it with the measured count', async () => {
    const loadAccounts = vi.fn(async () => [account({ keys: 6 })]);
    const text = await newAccountKeysSection(alarm, { loadAccounts, loadAiFlags: async () => noFlags });
    expect(loadAccounts).toHaveBeenCalledExactlyOnceWith(window);
    expect(text).toContain('6 keys from 1 account');
    expect(text).not.toContain('The alarm measured');
  });

  it('passes the measured count on, so a shorter list says so', async () => {
    const text = await newAccountKeysSection(alarm, {
      loadAccounts: async () => [account()],
      loadAiFlags: async () => noFlags,
    });
    expect(text).toContain('The alarm measured 6.');
  });

  it('degrades to a note, without the raw error, when the lookup fails', async () => {
    const warn = vi.spyOn(Logger, 'warn').mockImplementation(() => undefined);
    const text = await newAccountKeysSection(alarm, {
      loadAccounts: async () => {
        throw new Error('connect ECONNREFUSED db.internal.example');
      },
    });
    expect(text).toBe(
      `${SECTION_TITLE}\nNot available: the lookup failed. Open Accounts with API keys below to find them by hand.`
    );
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('ECONNREFUSED'));
  });

  it('gives up on a lookup that never answers', async () => {
    const warn = vi.spyOn(Logger, 'warn').mockImplementation(() => undefined);
    const text = await newAccountKeysSection(alarm, { loadAccounts: () => new Promise(() => {}), budgetMs: 20 });
    expect(text).toContain('Not available: the lookup timed out.');
    expect(warn).toHaveBeenCalledOnce();
  });

  it.each([
    ['fails', async () => Promise.reject(new Error('advisories unavailable'))],
    ['never answers', () => new Promise<AiFlags>(() => {})],
  ])('still lists the accounts when the AI flag read %s', async (_, loadAiFlags) => {
    vi.spyOn(Logger, 'warn').mockImplementation(() => undefined);
    const text = await newAccountKeysSection(alarm, {
      loadAccounts: async () => [account()],
      loadAiFlags,
      budgetMs: 50,
    });
    expect(text).toContain('AI flags could not be checked');
    expect(text).toContain('1. `plainname`');
  });
});
