import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

/**
 * Every caller of the shared credit writers (b4m-core/services/src/creditService/addCredits.ts) must
 * declare `balanceCap`; the type makes it required, and this pins what each one declared. Paid
 * credits and the account's own credits coming back are 'exempt'; every unpaid addition is
 * 'enforce', and an admin grant also refuses rather than clamps. Classified by who paid, not by
 * ledger type: an admin-comped subscription writes type 'subscription' like a paid one.
 *
 * A new caller fails here until it is added with its reason; a changed declaration fails until the
 * table is updated, which puts the reclassification in front of a reviewer.
 */
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

const WRITER_MODULE = 'b4m-core/services/src/creditService/addCredits.ts';
const SCAN_ROOTS = ['apps', 'b4m-core', 'packages'];
const SOURCE_FILE = /\.(ts|tsx|mts|cts)$/;
const NOT_SHIPPED = /(\.test\.|\.d\.ts$|\/__tests__\/|\/__test__\/|\/__mocks__\/)/;
const WRITER_CALL = /\baddCredits(?:WithLedgerRow)?\(/;

type Classification = {
  /** Each `balanceCap:` value in the file, in source order. */
  balanceCap: string[];
  /** Each `onBalanceCapExceeded:` value in the file, in source order. */
  onBalanceCapExceeded?: string[];
  why: string;
};

const EXPECTED: Record<string, Classification> = {
  'apps/client/server/billing/grantCreditPurchase.ts': {
    balanceCap: ["'exempt'"],
    why: 'credit pack purchase paid through Stripe',
  },
  'apps/workers/src/lib/userSubscriptions/serverUtils.ts': {
    balanceCap: [
      'subscriptionInvoiceBalanceCap(invoice)',
      'subscriptionInvoiceBalanceCap(invoice)',
      'subscriptionInvoiceBalanceCap(invoice)',
    ],
    why: 'org seats/renewals and user plan credits: exempt on a paid invoice, enforced on a comped ($0) one',
  },
  'apps/client/server/agents/createAgent.ts': {
    balanceCap: ["'exempt'"],
    why: "agent seed funding moved from the owner's own balance; agents have no cap",
  },
  'apps/client/server/agents/transferCreditsToAgent.ts': {
    balanceCap: ["'exempt'"],
    why: "transfer from the owner's own balance; agents have no cap",
  },
  'apps/client/server/agents/deleteAgent.ts': {
    balanceCap: ["'exempt'"],
    why: "the owner's own credits returned from a deleted agent",
  },
  'apps/client/server/admin/creditGrants/topUpOrg.ts': {
    balanceCap: ["'enforce'"],
    onBalanceCapExceeded: ["'refuse'"],
    why: 'admin org top-up and refund: free-form admin credits, refused past the cap',
  },
  'apps/client/server/admin/creditGrants/grantOrg.ts': {
    balanceCap: ["'enforce'"],
    onBalanceCapExceeded: ["'refuse'"],
    why: 'admin org grant initial credits',
  },
  'apps/client/server/admin/creditGrants/grantSubscription.ts': {
    balanceCap: ["'enforce'"],
    onBalanceCapExceeded: ["'refuse'", "'refuse'"],
    why: 'admin-granted individual (via grantIndividualAdminSubscription) and team subscriptions',
  },
  'apps/client/server/admin/creditGrants/selfCreditAdjustment.ts': {
    balanceCap: ["'enforce'"],
    onBalanceCapExceeded: ["'refuse'"],
    why: 'approved admin credit grant over the immediate limit, including a held self-grant',
  },
  'apps/client/server/subscriptions/grantIndividualAdminSubscription.ts': {
    balanceCap: ["'enforce'"],
    onBalanceCapExceeded: ['params.onBalanceCapExceeded'],
    why: 'admin-comped subscription credits; the admin route refuses, a partner rule clamps',
  },
  'apps/client/pages/api/admin/delegated-invites/apply-to-existing.ts': {
    balanceCap: ["'enforce'"],
    onBalanceCapExceeded: ["'refuse'"],
    why: 'admin applies a grant package to an existing user, refused past the cap',
  },
  'apps/client/pages/api/organizations/[id]/index.ts': {
    balanceCap: ["'enforce'"],
    onBalanceCapExceeded: ["'refuse'"],
    why: 'admin edit of an org balance',
  },
  'b4m-core/services/src/userService/adminUpdate.ts': {
    balanceCap: ["'enforce'"],
    onBalanceCapExceeded: ["'refuse'"],
    why: 'admin edit-user credit adjustment',
  },
  'packages/server-utils/src/admin/usersBulk/adapters.ts': {
    balanceCap: ["purpose === 'deduction_reversal' ? ('exempt' as const) : ('enforce' as const)"],
    onBalanceCapExceeded: ["'refuse'"],
    why: 'ordinary admin grants enforce/refuse; only trusted undo returns a recorded deduction exempt',
  },
  'apps/client/server/entitlements/signupDomainGrant.ts': {
    balanceCap: ["'enforce'"],
    onBalanceCapExceeded: ["'clamp'"],
    why: 'email-domain signup credits, and the partner rule subscription grant (clamped)',
  },
  'apps/client/server/partners/bedrocknewsPuzzleReward.ts': {
    balanceCap: ["'enforce'"],
    why: 'partner puzzle rewards',
  },
  'b4m-core/services/src/creditService/payCreditReward.ts': {
    balanceCap: ["'enforce'"],
    why: 'referral, arena, gear and milestone rewards; callers cannot choose',
  },
  'b4m-core/services/src/userService/freeCredits.ts': {
    balanceCap: ["'enforce'"],
    why: 'flat signup grant (verify link, OTC, OAuth, invite-code and grant-package amounts); an admin held release refuses',
  },
  'b4m-core/services/src/userService/stagedSignupGrant.ts': {
    balanceCap: ["'enforce'"],
    onBalanceCapExceeded: ['adapters.onBalanceCapExceeded'],
    why: 'staged signup tranches, unlocks and drip: clamps, except an admin release (held or remaining), which refuses',
  },
  'b4m-core/services/src/userService/inviteBonus.ts': {
    balanceCap: ["'enforce'"],
    why: 'invite bonus',
  },
  'packages/scripts/backfillPendingFreeCredits.ts': {
    balanceCap: ["'enforce'"],
    why: 'signup credit backfill',
  },
};

/** Object-literal values only: a type member (`onBalanceCapExceeded: 'clamp' | 'refuse';`) ends in `;`. */
const valuesOf = (source: string, key: string) =>
  [...source.matchAll(new RegExp(`\\b${key}:\\s*([^,\\n}]+)`, 'g'))]
    .map(match => match[1].trim())
    .filter(value => !value.endsWith(';'))
    .map(value => value.replace(/\s+as const$/, ''));

function writerCallers(): Map<string, Classification> {
  const out = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', '--', ...SCAN_ROOTS], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  const callers = new Map<string, Classification>();
  for (const file of out.split('\n')) {
    if (!SOURCE_FILE.test(file) || NOT_SHIPPED.test(file) || file === WRITER_MODULE) continue;
    const source = readFileSync(path.join(REPO_ROOT, file), 'utf8');
    if (!WRITER_CALL.test(source)) continue;
    const onBalanceCapExceeded = valuesOf(source, 'onBalanceCapExceeded');
    callers.set(file, {
      balanceCap: valuesOf(source, 'balanceCap'),
      ...(onBalanceCapExceeded.length > 0 ? { onBalanceCapExceeded } : {}),
      why: EXPECTED[file]?.why ?? '',
    });
  }
  return callers;
}

describe('credit balance cap classification', () => {
  const callers = writerCallers();

  it('knows every caller of the shared credit writers', () => {
    expect([...callers.keys()].sort()).toEqual(Object.keys(EXPECTED).sort());
  });

  it.each(Object.entries(EXPECTED))('%s declares its classification', (file, expected) => {
    expect(callers.get(file)).toEqual(expected);
  });

  it('exempts only paid credits and the account returning its own', () => {
    const exempt = Object.entries(EXPECTED)
      .filter(([, { balanceCap }]) =>
        balanceCap.some(value => value.includes("'exempt'") || value.startsWith('subscriptionInvoiceBalanceCap('))
      )
      .map(([file]) => file)
      .sort();
    expect(exempt).toEqual(
      [
        'apps/client/server/billing/grantCreditPurchase.ts',
        'apps/workers/src/lib/userSubscriptions/serverUtils.ts',
        'apps/client/server/agents/createAgent.ts',
        'apps/client/server/agents/transferCreditsToAgent.ts',
        'apps/client/server/agents/deleteAgent.ts',
        'packages/server-utils/src/admin/usersBulk/adapters.ts',
      ].sort()
    );
  });
});
