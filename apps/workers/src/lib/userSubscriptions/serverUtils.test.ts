import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import Stripe from 'stripe';
import { subscriptionRepository } from '@bike4mind/server-utils/models/Subscription';
import {
  billingMismatchRepository,
  creditTransactionRepository,
  organizationRepository,
  userRepository,
  withTransaction,
} from '@bike4mind/database';
import { creditService, organizationService } from '@bike4mind/services';
import { emitMetric } from '@bike4mind/server-utils/utils/cloudwatch';
import { sendToClient } from '@bike4mind/server-utils/websocket/utils';
import {
  handleOrganizationSubscriptionInvoice,
  handleUserSubscriptionInvoice,
  resolveSeatChangeFromInvoice,
} from './serverUtils';
import { SubscriptionOwnerType, SubscriptionSource } from '@bike4mind/server-utils/lib/subscriptions/types';
import type { Logger } from '@bike4mind/observability';
import { getTeamPlanSettings } from '@bike4mind/server-utils/services/teamPlanSettings';

// Vitest hoists these mocks above the imports.
vi.mock('@bike4mind/server-utils/models/Subscription', () => ({
  subscriptionRepository: {
    findByStripeSubscriptionId: vi.fn(),
    // The org duplicate guard must not read active-only, or a past_due row is invisible to it
    // and a second live Stripe subscription gets created. Present but throwing: a revert fails
    // loudly here rather than silently returning [].
    findActiveSubscriptionsByOwner: vi.fn(() => {
      throw new Error('the org duplicate guard must read non-terminal rows; active-only hides past_due');
    }),
    findNonTerminalSubscriptionsByOwner: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
    flipAdminGrantToStripe: vi.fn(),
  },
  Subscription: {},
}));

// Covered in applyPlanStorageLimit.test.ts; here only when the invoice path calls it.
const { mockApplyPlanStorageLimit } = vi.hoisted(() => ({ mockApplyPlanStorageLimit: vi.fn() }));
vi.mock('./applyPlanStorageLimit', () => ({ applyPlanStorageLimit: mockApplyPlanStorageLimit }));

vi.mock('@bike4mind/database', () => {
  return {
    creditLotRepository: {},
    userRepository: {
      findById: vi.fn().mockResolvedValue({ id: 'u1', email: 'owner@acme.com' }),
      findByStripeCustomerId: vi.fn(),
      update: vi.fn().mockResolvedValue(undefined),
    },
    organizationRepository: {
      findById: vi.fn(),
      findByStripeCustomerId: vi.fn(),
      update: vi.fn().mockResolvedValue(undefined),
    },
    creditTransactionRepository: { findByPaymentIntentId: vi.fn().mockResolvedValue(null) },
    billingMismatchRepository: { upsertOpen: vi.fn().mockResolvedValue(true) },
    withTransaction: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  };
});

vi.mock('@bike4mind/services', () => ({
  creditService: { addCredits: vi.fn().mockResolvedValue(undefined) },
  organizationService: { create: vi.fn() },
}));

vi.mock('@bike4mind/server-utils/websocket/utils', () => ({
  sendToClient: vi.fn().mockResolvedValue(undefined),
}));

// Admin-configurable team-plan knobs, pinned to their defaults (see packages/server-utils/src/services/teamPlanSettings).
vi.mock('@bike4mind/server-utils/services/teamPlanSettings', () => ({
  getTeamPlanSettings: vi.fn(async () => ({ minSeats: 4, maxSeats: 100, creditsPerSeat: 50000 })),
}));
vi.mock('@bike4mind/server-utils/utils/cloudwatch', () => ({
  emitMetric: vi.fn().mockResolvedValue(undefined),
}));

// The webhook's duplicate check reads the customer's live subscriptions from Stripe (billingBackstop.ts).
const { mockStripeList } = vi.hoisted(() => ({ mockStripeList: vi.fn() }));
vi.mock('@bike4mind/server-utils/integrations/stripe/stripe', () => ({
  stripe: { subscriptions: { list: mockStripeList } },
}));
beforeEach(() => {
  mockStripeList.mockReset().mockResolvedValue({ data: [], has_more: false });
});

/** A subscription as Stripe lists it for the customer, in this stage unless overridden. */
const listedSubscription = (id: string, priceId: string, overrides: Record<string, unknown> = {}) => ({
  id,
  status: 'active',
  created: 1600000000,
  metadata: { stage: 'test' },
  items: { data: [{ price: { id: priceId, product: `prod_for_${priceId}` } }] },
  ...overrides,
});

vi.mock('sst', () => ({
  // vitest mock stub, not a real WebSocket connection.
  // nosemgrep: javascript.lang.security.detect-insecure-websocket.detect-insecure-websocket
  Resource: { App: { stage: 'test' }, websocket: { managementEndpoint: 'ws://test' } },
}));

const logger = {
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
} as unknown as Logger;

const buildInvoice = (): Stripe.Invoice =>
  ({
    id: 'in_test',
    customer: 'cus_test',
    billing_reason: 'subscription_create',
    created: 1700000000,
    lines: { data: [{ quantity: 4 }] },
    payments: { data: [] },
  }) as unknown as Stripe.Invoice;

const buildSubscription = (): Stripe.Subscription =>
  ({
    id: 'sub_stripe_xyz',
    status: 'active',
    created: 1700000000,
    customer: 'cus_test',
    currency: 'usd',
    cancel_at_period_end: false,
    cancel_at: null,
    trial_end: null,
    items: {
      data: [
        {
          quantity: 4,
          price: {
            id: 'price_org',
            product: 'prod_for_price_org',
            unit_amount: 1500,
            currency: 'usd',
            recurring: { interval: 'month', interval_count: 1 },
          },
          current_period_start: 1700000000,
          current_period_end: 1702592000,
        },
      ],
    },
  }) as unknown as Stripe.Subscription;

// The mirror fields buildSubscription projects to (stripeMirrorFields).
const orgMirror = {
  unitAmount: 1500,
  currency: 'usd',
  interval: 'month',
  intervalCount: 1,
  cancelAtPeriodEnd: false,
  cancelAt: null,
  trialEndsAt: null,
  stripeCustomerId: 'cus_test',
  lastSyncedAt: expect.any(Date),
};

describe('organization invoice storage synchronization', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(organizationRepository.findByStripeCustomerId).mockResolvedValue(null);
  });

  it.each(['subscription_create', 'subscription_cycle', 'subscription_update'] as const)(
    'synchronizes %s from the persisted subscription owner',
    async billing_reason => {
      const sub = buildSubscription();
      vi.mocked(subscriptionRepository.findByStripeSubscriptionId).mockResolvedValue({
        ownerType: SubscriptionOwnerType.Organization,
        ownerId: 'stored-org',
      } as NonNullable<Awaited<ReturnType<typeof subscriptionRepository.findByStripeSubscriptionId>>>);
      await handleOrganizationSubscriptionInvoice(
        { ...buildInvoice(), billing_reason },
        sub,
        { userId: 'u1', stage: 'test', ownerType: SubscriptionOwnerType.Organization },
        logger
      );
      expect(mockApplyPlanStorageLimit).toHaveBeenCalledWith(sub, 'stored-org', logger, 'Organization');
    }
  );

  it('does not adopt the storage of a refused subscription with no stored row', async () => {
    vi.mocked(subscriptionRepository.findByStripeSubscriptionId).mockResolvedValue(null);
    await handleOrganizationSubscriptionInvoice(
      buildInvoice(),
      buildSubscription(),
      {
        userId: 'u1',
        stage: 'test',
        ownerType: SubscriptionOwnerType.Organization,
      },
      logger
    );
    expect(mockApplyPlanStorageLimit).not.toHaveBeenCalled();
  });

  it('does not retry a committed invoice when storage owner lookup fails', async () => {
    // The first lookup is the pre-transaction replay check; the failing one is the post-commit owner lookup.
    vi.mocked(subscriptionRepository.findByStripeSubscriptionId)
      .mockResolvedValueOnce(null)
      .mockRejectedValueOnce(new Error('lookup failed'));
    await expect(
      handleOrganizationSubscriptionInvoice(
        buildInvoice(),
        buildSubscription(),
        {
          userId: 'u1',
          stage: 'test',
          ownerType: SubscriptionOwnerType.Organization,
        },
        logger
      )
    ).resolves.toBeUndefined();
    expect(logger.error).toHaveBeenCalled();
    expect(emitMetric).toHaveBeenCalledWith('Lumina5/Entitlements', 'PlanStorageLimitFailed', 1, {
      reason: 'owner_lookup_failed',
    });
  });

  it('does not apply storage when the stored subscription belongs to a user', async () => {
    vi.mocked(subscriptionRepository.findByStripeSubscriptionId).mockResolvedValue({
      ownerType: SubscriptionOwnerType.User,
      ownerId: 'stored-user',
    } as NonNullable<Awaited<ReturnType<typeof subscriptionRepository.findByStripeSubscriptionId>>>);
    await handleOrganizationSubscriptionInvoice(
      buildInvoice(),
      buildSubscription(),
      { userId: 'u1', stage: 'test', ownerType: SubscriptionOwnerType.Organization },
      logger
    );
    expect(mockApplyPlanStorageLimit).not.toHaveBeenCalled();
  });
});

describe('handleOrganizationSubscriptionInvoice — conversion flip', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    (subscriptionRepository.findByStripeSubscriptionId as any).mockResolvedValue(null);
  });

  it('atomically flips an existing admin_grant Subscription in place instead of creating a new one', async () => {
    (organizationRepository.findById as any).mockResolvedValue({
      id: 'org1',
      name: 'Acme',
      users: [],
    });
    (subscriptionRepository.findNonTerminalSubscriptionsByOwner as any).mockResolvedValue([
      {
        id: 'subDoc_admin_grant',
        source: SubscriptionSource.AdminGrant,
        subscriptionId: undefined,
        ownerType: SubscriptionOwnerType.Organization,
        ownerId: 'org1',
      },
    ]);
    (subscriptionRepository.flipAdminGrantToStripe as any).mockResolvedValue({
      id: 'subDoc_admin_grant',
      source: SubscriptionSource.Stripe,
      subscriptionId: 'sub_stripe_xyz',
    });

    await handleOrganizationSubscriptionInvoice(
      buildInvoice(),
      buildSubscription(),
      {
        userId: 'u1',
        stage: 'test',
        ownerType: SubscriptionOwnerType.Organization,
        organizationId: 'org1',
      } as any,
      logger
    );

    expect(subscriptionRepository.flipAdminGrantToStripe).toHaveBeenCalledWith(
      'subDoc_admin_grant',
      expect.objectContaining({
        source: SubscriptionSource.Stripe,
        subscriptionId: 'sub_stripe_xyz',
        priceId: 'price_org',
        status: 'active',
        quantity: 4,
        ...orgMirror,
      })
    );
    expect(subscriptionRepository.create).not.toHaveBeenCalled();
  });

  it('skips when a concurrent writer already won the admin_grant flip race', async () => {
    // Two webhook deliveries can arrive in parallel for the same conversion.
    // The first wins flipAdminGrantToStripe (returns the updated doc); the
    // second sees null (filter no longer matches) and must NOT grant credits
    // again or create a duplicate row.
    (organizationRepository.findById as any).mockResolvedValue({ id: 'org_race', name: 'R', users: [] });
    (subscriptionRepository.findNonTerminalSubscriptionsByOwner as any).mockResolvedValue([
      {
        id: 'doc_race',
        source: SubscriptionSource.AdminGrant,
        ownerType: SubscriptionOwnerType.Organization,
        ownerId: 'org_race',
      },
    ]);
    (subscriptionRepository.flipAdminGrantToStripe as any).mockResolvedValue(null);

    await handleOrganizationSubscriptionInvoice(
      buildInvoice(),
      buildSubscription(),
      { userId: 'u1', stage: 'test', ownerType: SubscriptionOwnerType.Organization, organizationId: 'org_race' } as any,
      logger
    );

    expect(subscriptionRepository.create).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('already flipped by a concurrent writer'));
  });

  it('creates a fresh Subscription when no admin_grant exists for the org', async () => {
    (organizationRepository.findById as any).mockResolvedValue({
      id: 'org2',
      name: 'Beta',
      users: [],
    });
    (subscriptionRepository.findNonTerminalSubscriptionsByOwner as any).mockResolvedValue([]);

    await handleOrganizationSubscriptionInvoice(
      buildInvoice(),
      buildSubscription(),
      {
        userId: 'u1',
        stage: 'test',
        ownerType: SubscriptionOwnerType.Organization,
        organizationId: 'org2',
      } as any,
      logger
    );

    expect(subscriptionRepository.create).toHaveBeenCalledWith(
      expect.objectContaining({
        ownerType: SubscriptionOwnerType.Organization,
        ownerId: 'org2',
        subscriptionId: 'sub_stripe_xyz',
        source: SubscriptionSource.Stripe,
        quantity: 4,
        ...orgMirror,
      })
    );
    expect(subscriptionRepository.update).not.toHaveBeenCalled();
  });

  it('stores the campaign touches the org checkout recorded on the new subscription row', async () => {
    (organizationRepository.findById as any).mockResolvedValue({ id: 'org2', name: 'Beta', users: [] });
    (subscriptionRepository.findNonTerminalSubscriptionsByOwner as any).mockResolvedValue([]);
    const sub = {
      ...buildSubscription(),
      metadata: { acq_first_source: 'reddit', acq_last_source: 'email', acq_last_campaign: 'launch' },
    } as unknown as Stripe.Subscription;

    await handleOrganizationSubscriptionInvoice(
      buildInvoice(),
      sub,
      { userId: 'u1', stage: 'test', ownerType: SubscriptionOwnerType.Organization, organizationId: 'org2' } as any,
      logger
    );

    expect(subscriptionRepository.create).toHaveBeenCalledWith(
      expect.objectContaining({
        acquisition: { firstTouch: { source: 'reddit' }, lastTouch: { source: 'email', campaign: 'launch' } },
      })
    );
  });

  it('refuses to create a duplicate Stripe Subscription if one already exists for the org', async () => {
    // Simulates a double-Convert-to-paid race: the first checkout already
    // flipped the admin_grant to source=stripe; a second checkout completes
    // and arrives at the webhook. We must NOT create a second active row,
    // because the customer would then be billed for both subscriptions.
    (organizationRepository.findById as any).mockResolvedValue({
      id: 'org3',
      name: 'Gamma',
      users: [],
    });
    (subscriptionRepository.findNonTerminalSubscriptionsByOwner as any).mockResolvedValue([
      {
        id: 'subDoc_existing_stripe',
        source: SubscriptionSource.Stripe,
        subscriptionId: 'sub_stripe_first',
        ownerType: SubscriptionOwnerType.Organization,
        ownerId: 'org3',
      },
    ]);

    await handleOrganizationSubscriptionInvoice(
      buildInvoice(),
      buildSubscription(),
      {
        userId: 'u1',
        stage: 'test',
        ownerType: SubscriptionOwnerType.Organization,
        organizationId: 'org3',
      } as any,
      logger
    );

    expect(subscriptionRepository.create).not.toHaveBeenCalled();
    expect(creditService.addCredits).not.toHaveBeenCalled();
    expect(emitMetric).toHaveBeenCalledWith(
      'Lumina5/Billing',
      'DuplicateLiveSubscription',
      1,
      { Stage: 'test' },
      'Count'
    );
    expect(billingMismatchRepository.upsertOpen).toHaveBeenCalledWith(
      {
        stripeSubscriptionId: 'sub_stripe_xyz',
        kind: 'duplicate_live',
        subscriptionRowId: null,
        ownerType: SubscriptionOwnerType.Organization,
        ownerId: 'org3',
        stripeCustomerId: 'cus_test',
        fields: [{ field: 'duplicateOf', mongo: null, stripe: 'sub_stripe_first' }],
        stripeStatus: 'active',
      },
      expect.any(Date)
    );
    expect(subscriptionRepository.flipAdminGrantToStripe).not.toHaveBeenCalled();
    expect(logger.error).toHaveBeenCalledWith(
      expect.stringContaining('Second live Stripe subscription sub_stripe_xyz'),
      expect.anything()
    );
  });

  it('records a second live Stripe subscription that has no row, and flags it as a duplicate', async () => {
    vi.mocked(organizationRepository.findById).mockResolvedValue({ id: 'org4', name: 'Delta', users: [] } as never);
    vi.mocked(subscriptionRepository.findNonTerminalSubscriptionsByOwner).mockResolvedValue([]);
    vi.mocked(subscriptionRepository.create).mockResolvedValue({ _id: 'row_org_new' } as never);
    mockStripeList.mockResolvedValue({ data: [listedSubscription('sub_org_rowless', 'price_org')], has_more: false });

    await handleOrganizationSubscriptionInvoice(
      buildInvoice(),
      buildSubscription(),
      { userId: 'u1', stage: 'test', ownerType: SubscriptionOwnerType.Organization, organizationId: 'org4' },
      logger
    );

    expect(mockStripeList).toHaveBeenCalledWith({ customer: 'cus_test', limit: 100 });
    expect(subscriptionRepository.create).toHaveBeenCalledWith(
      expect.objectContaining({ subscriptionId: 'sub_stripe_xyz', ownerId: 'org4' })
    );
    expect(creditService.addCredits).toHaveBeenCalled();
    expect(emitMetric).toHaveBeenCalledWith(
      'Lumina5/Billing',
      'DuplicateLiveSubscription',
      1,
      { Stage: 'test' },
      'Count'
    );
    expect(billingMismatchRepository.upsertOpen).toHaveBeenCalledWith(
      expect.objectContaining({
        stripeSubscriptionId: 'sub_stripe_xyz',
        kind: 'duplicate_live',
        subscriptionRowId: 'row_org_new',
        ownerId: 'org4',
        fields: [{ field: 'duplicateOf', mongo: null, stripe: 'sub_org_rowless' }],
      }),
      expect.any(Date)
    );
  });

  it('refuses to create a duplicate row beside a past_due Stripe subscription', async () => {
    // The row the guard used to miss: an active-only read returns [] for this org, so the
    // webhook recorded a second Subscription while Stripe kept dunning the first.
    (organizationRepository.findById as any).mockResolvedValue({ id: 'org_dunning', name: 'Delta', users: [] });
    (subscriptionRepository.findNonTerminalSubscriptionsByOwner as any).mockResolvedValue([
      {
        id: 'subDoc_dunning',
        source: SubscriptionSource.Stripe,
        subscriptionId: 'sub_stripe_dunned',
        status: 'past_due',
        ownerType: SubscriptionOwnerType.Organization,
        ownerId: 'org_dunning',
      },
    ]);

    await handleOrganizationSubscriptionInvoice(
      buildInvoice(),
      buildSubscription(),
      {
        userId: 'u1',
        stage: 'test',
        ownerType: SubscriptionOwnerType.Organization,
        organizationId: 'org_dunning',
      } as any,
      logger
    );

    expect(subscriptionRepository.create).not.toHaveBeenCalled();
    expect(subscriptionRepository.flipAdminGrantToStripe).not.toHaveBeenCalled();
    expect(logger.error).toHaveBeenCalledWith(
      expect.stringContaining('Second live Stripe subscription sub_stripe_xyz'),
      expect.anything()
    );
  });
});

describe('handleOrganizationSubscriptionInvoice - seat sync on initial purchase', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    (subscriptionRepository.findByStripeSubscriptionId as any).mockResolvedValue(null);
    (subscriptionRepository.findNonTerminalSubscriptionsByOwner as any).mockResolvedValue([]);
  });

  it('writes organization.seats to the purchased quantity for an existing org (regression: seats stuck at default)', async () => {
    // The org starts at the schema default of 10; the checkout was for 4 seats.
    // Before the fix, the existing-org subscription_create path granted credits and
    // created the Subscription row but never touched organization.seats.
    (organizationRepository.findById as any).mockResolvedValue({ id: 'org_seats', name: 'Acme', users: [], seats: 10 });

    await handleOrganizationSubscriptionInvoice(
      buildInvoice(),
      buildSubscription(),
      {
        userId: 'u1',
        stage: 'test',
        ownerType: SubscriptionOwnerType.Organization,
        organizationId: 'org_seats',
      } as any,
      logger
    );

    expect(organizationRepository.update).toHaveBeenCalledWith(expect.objectContaining({ id: 'org_seats', seats: 4 }));
  });

  it('does not rewrite seats when they already match the purchased quantity (idempotent on retry)', async () => {
    (organizationRepository.findById as any).mockResolvedValue({ id: 'org_seats', name: 'Acme', users: [], seats: 4 });

    await handleOrganizationSubscriptionInvoice(
      buildInvoice(),
      buildSubscription(),
      {
        userId: 'u1',
        stage: 'test',
        ownerType: SubscriptionOwnerType.Organization,
        organizationId: 'org_seats',
      } as any,
      logger
    );

    expect(organizationRepository.update).not.toHaveBeenCalled();
  });

  it('does not rewrite seats when a different active Stripe subscription exists (refused duplicate)', async () => {
    // Double-checkout race: a first Stripe sub (quantity 12) is already active when a
    // second subscription_create (the buildSubscription() 4-seat sub) arrives. The
    // handler refuses to create the duplicate, so it must NOT adopt the refused sub's
    // quantity into organization.seats.
    (organizationRepository.findById as any).mockResolvedValue({ id: 'org_dup', name: 'Acme', users: [], seats: 12 });
    (subscriptionRepository.findNonTerminalSubscriptionsByOwner as any).mockResolvedValue([
      { id: 's_first', source: SubscriptionSource.Stripe, subscriptionId: 'sub_first', quantity: 12 },
    ]);

    await handleOrganizationSubscriptionInvoice(
      buildInvoice(),
      buildSubscription(),
      {
        userId: 'u1',
        stage: 'test',
        ownerType: SubscriptionOwnerType.Organization,
        organizationId: 'org_dup',
      } as any,
      logger
    );

    expect(organizationRepository.update).not.toHaveBeenCalled();
    expect(subscriptionRepository.create).not.toHaveBeenCalled();
    expect(logger.error).toHaveBeenCalledWith(
      expect.stringContaining('Second live Stripe subscription sub_stripe_xyz'),
      expect.anything()
    );
  });

  it('does not rewrite seats when a different delinquent Stripe subscription exists (refused duplicate)', async () => {
    // The paired skip: widening the duplicate guard without widening this would adopt the
    // refused past_due sub's quantity into organization.seats, desyncing seats from what
    // Stripe is actually billing.
    (organizationRepository.findById as any).mockResolvedValue({
      id: 'org_dun_seats',
      name: 'Acme',
      users: [],
      seats: 12,
    });
    (subscriptionRepository.findNonTerminalSubscriptionsByOwner as any).mockResolvedValue([
      {
        id: 's_dunned',
        source: SubscriptionSource.Stripe,
        subscriptionId: 'sub_dunned',
        status: 'past_due',
        quantity: 12,
      },
    ]);

    await handleOrganizationSubscriptionInvoice(
      buildInvoice(),
      buildSubscription(),
      {
        userId: 'u1',
        stage: 'test',
        ownerType: SubscriptionOwnerType.Organization,
        organizationId: 'org_dun_seats',
      } as any,
      logger
    );

    expect(organizationRepository.update).not.toHaveBeenCalled();
    expect(subscriptionRepository.create).not.toHaveBeenCalled();
    expect(logger.error).toHaveBeenCalledWith(
      expect.stringContaining('Second live Stripe subscription sub_stripe_xyz'),
      expect.anything()
    );
  });
});

describe('handleOrganizationSubscriptionInvoice - new team on event redelivery', () => {
  const newTeamMetadata = {
    userId: 'u1',
    stage: 'test',
    ownerType: SubscriptionOwnerType.Organization,
    newOrganizationName: 'Brand New Team',
  } as unknown as Parameters<typeof handleOrganizationSubscriptionInvoice>[2];

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(subscriptionRepository.findByStripeSubscriptionId).mockResolvedValue(null);
    vi.mocked(subscriptionRepository.findNonTerminalSubscriptionsByOwner).mockResolvedValue([]);
    vi.mocked(organizationRepository.findByStripeCustomerId).mockResolvedValue(null);
  });

  it('creates the team org with the purchased seats on first delivery', async () => {
    vi.mocked(organizationService.create).mockResolvedValue({
      id: 'org_new',
      name: 'Brand New Team',
      users: [],
    } as unknown as Awaited<ReturnType<typeof organizationService.create>>);

    await handleOrganizationSubscriptionInvoice(buildInvoice(), buildSubscription(), newTeamMetadata, logger);

    expect(organizationService.create).toHaveBeenCalledTimes(1);
    expect(vi.mocked(organizationService.create).mock.calls[0][1]).toMatchObject({
      name: 'Brand New Team',
      seats: 4,
      stripeCustomerId: 'cus_test',
    });
    expect(subscriptionRepository.create).toHaveBeenCalledWith(expect.objectContaining({ ownerId: 'org_new' }));
    expect(creditService.addCredits).toHaveBeenCalledWith(
      expect.objectContaining({ ownerId: 'org_new', credits: 4 * 50000 }),
      expect.anything()
    );
  });

  it('reuses the org already created for this Stripe customer instead of creating a duplicate', async () => {
    vi.mocked(organizationRepository.findByStripeCustomerId).mockResolvedValue({
      id: 'org_from_first_delivery',
      name: 'Brand New Team',
      users: [],
    } as unknown as Awaited<ReturnType<typeof organizationRepository.findByStripeCustomerId>>);
    vi.mocked(subscriptionRepository.findByStripeSubscriptionId).mockResolvedValue({
      id: 'subDoc_existing',
    } as unknown as Awaited<ReturnType<typeof subscriptionRepository.findByStripeSubscriptionId>>);

    await handleOrganizationSubscriptionInvoice(buildInvoice(), buildSubscription(), newTeamMetadata, logger);

    expect(organizationRepository.findByStripeCustomerId).toHaveBeenCalledWith('cus_test');
    expect(organizationService.create).not.toHaveBeenCalled();
    expect(subscriptionRepository.create).not.toHaveBeenCalled();
    expect(creditService.addCredits).not.toHaveBeenCalled();
  });
});

describe('handleOrganizationSubscriptionInvoice - purchaser no longer exists', () => {
  const metadata = {
    userId: 'u_gone',
    stage: 'test',
    ownerType: SubscriptionOwnerType.Organization,
    organizationId: 'org_team',
  } as unknown as Parameters<typeof handleOrganizationSubscriptionInvoice>[2];

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(userRepository.findById).mockResolvedValue(null);
    vi.mocked(subscriptionRepository.findByStripeSubscriptionId).mockResolvedValue(null);
    vi.mocked(subscriptionRepository.findNonTerminalSubscriptionsByOwner).mockResolvedValue([]);
    vi.mocked(organizationRepository.findById).mockResolvedValue({
      id: 'org_team',
      name: 'Team',
      users: [],
      seats: 4,
    } as unknown as Awaited<ReturnType<typeof organizationRepository.findById>>);
  });

  afterEach(() => {
    vi.mocked(userRepository.findById).mockResolvedValue({ id: 'u1', email: 'owner@acme.com' } as never);
  });

  it('still grants credits for an existing org when the subscription metadata names a deleted user', async () => {
    await handleOrganizationSubscriptionInvoice(buildInvoice(), buildSubscription(), metadata, logger);

    expect(creditService.addCredits).toHaveBeenCalledWith(
      expect.objectContaining({ ownerId: 'org_team', credits: 4 * 50000 }),
      expect.anything()
    );
  });

  it('notifies the current owner when it differs from the checkout purchaser', async () => {
    vi.mocked(organizationRepository.findById).mockResolvedValue({
      id: 'org_team',
      name: 'Team',
      userId: 'u_current_owner',
      users: [],
      seats: 4,
    } as unknown as Awaited<ReturnType<typeof organizationRepository.findById>>);

    await handleOrganizationSubscriptionInvoice(buildInvoice(), buildSubscription(), metadata, logger);

    for (const queryKey of [['subscriptions'], ['organizations']]) {
      expect(sendToClient).toHaveBeenCalledWith('u_current_owner', 'ws://test', {
        action: 'invalidate_query',
        queryKey,
      });
    }
  });

  it('grants renewal credits when the purchaser no longer exists', async () => {
    vi.mocked(organizationRepository.findByStripeCustomerId).mockResolvedValue({
      id: 'org_team',
      name: 'Team',
      users: [],
      seats: 4,
    } as unknown as Awaited<ReturnType<typeof organizationRepository.findByStripeCustomerId>>);

    await handleOrganizationSubscriptionInvoice(
      { ...buildInvoice(), billing_reason: 'subscription_cycle' } as Stripe.Invoice,
      buildSubscription(),
      metadata,
      logger
    );

    expect(creditService.addCredits).toHaveBeenCalledWith(
      expect.objectContaining({ ownerId: 'org_team', credits: 4 * 50000 }),
      expect.anything()
    );
  });

  it('records a paid org renewal with no row as an orphan, after granting', async () => {
    vi.mocked(organizationRepository.findByStripeCustomerId).mockResolvedValue({
      id: 'org_team',
      name: 'Team',
      users: [],
      seats: 4,
    } as unknown as Awaited<ReturnType<typeof organizationRepository.findByStripeCustomerId>>);

    await handleOrganizationSubscriptionInvoice(
      { ...buildInvoice(), billing_reason: 'subscription_cycle' } as Stripe.Invoice,
      buildSubscription(),
      metadata,
      logger
    );

    expect(creditService.addCredits).toHaveBeenCalledTimes(1);
    expect(emitMetric).toHaveBeenCalledWith('Lumina5/Billing', 'RenewalWithoutRow', 1, { Stage: 'test' }, 'Count');
    expect(billingMismatchRepository.upsertOpen).toHaveBeenCalledWith(
      expect.objectContaining({
        stripeSubscriptionId: 'sub_stripe_xyz',
        kind: 'orphan_stripe',
        subscriptionRowId: null,
      }),
      expect.any(Date)
    );
  });

  it('errors and counts a paid org renewal whose customer matches no organization', async () => {
    vi.mocked(organizationRepository.findByStripeCustomerId).mockResolvedValue(null);

    await handleOrganizationSubscriptionInvoice(
      { ...buildInvoice(), billing_reason: 'subscription_cycle' } as Stripe.Invoice,
      buildSubscription(),
      metadata,
      logger
    );

    expect(creditService.addCredits).not.toHaveBeenCalled();
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('No organization for Stripe customer cus_test'));
    expect(emitMetric).toHaveBeenCalledWith('Lumina5/Entitlements', 'EntitlementSkipped', 1, {
      reason: 'organization_not_found',
    });
    expect(billingMismatchRepository.upsertOpen).not.toHaveBeenCalled();
  });

  it('does not create a new team for a purchaser that no longer exists', async () => {
    vi.mocked(organizationRepository.findByStripeCustomerId).mockResolvedValue(null);

    await handleOrganizationSubscriptionInvoice(
      buildInvoice(),
      buildSubscription(),
      { ...metadata, organizationId: undefined, newOrganizationName: 'Ghost Team' } as typeof metadata,
      logger
    );

    expect(organizationService.create).not.toHaveBeenCalled();
    expect(creditService.addCredits).not.toHaveBeenCalled();
    expect(emitMetric).toHaveBeenCalledWith('Lumina5/Entitlements', 'EntitlementSkipped', 1, {
      reason: 'purchaser_not_found',
    });
  });

  it('errors and counts a paid org invoice with no customer', async () => {
    await handleOrganizationSubscriptionInvoice(
      { ...buildInvoice(), customer: null } as unknown as Stripe.Invoice,
      buildSubscription(),
      metadata,
      logger
    );

    expect(logger.error).toHaveBeenCalledWith('Invoice without customer: in_test');
    expect(emitMetric).toHaveBeenCalledWith('Lumina5/Entitlements', 'EntitlementSkipped', 1, {
      reason: 'invoice_without_customer',
    });
    expect(creditService.addCredits).not.toHaveBeenCalled();
  });
});

describe('handleOrganizationSubscriptionInvoice - seat increase credits', () => {
  const buildSeatChangeInvoice = (lines: Array<{ amount: number; quantity: number }>): Stripe.Invoice =>
    ({
      id: 'in_seats',
      customer: 'cus_test',
      billing_reason: 'subscription_update',
      // Same instant as the period start, so the proration factor is exactly 1.
      created: 1700000000,
      lines: { data: lines },
      payments: { data: [] },
    }) as unknown as Stripe.Invoice;

  const buildSixSeatSubscription = (): Stripe.Subscription => {
    const subscription = buildSubscription();
    subscription.items.data[0].quantity = 6;
    return subscription;
  };

  const orgMetadata = {
    userId: 'u1',
    stage: 'test',
    ownerType: SubscriptionOwnerType.Organization,
    organizationId: 'org_team',
  } as unknown as Parameters<typeof handleOrganizationSubscriptionInvoice>[2];

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(organizationRepository.findByStripeCustomerId).mockResolvedValue({
      id: 'org_team',
      name: 'Team',
      users: [],
      seats: 4,
    } as unknown as Awaited<ReturnType<typeof organizationRepository.findByStripeCustomerId>>);
  });

  it.each([
    [
      'credit line first',
      [
        { amount: -10000, quantity: 4 },
        { amount: 15000, quantity: 6 },
      ],
    ],
    [
      'charge line first',
      [
        { amount: 15000, quantity: 6 },
        { amount: -10000, quantity: 4 },
      ],
    ],
  ])('grants credits for the added seats regardless of line order (%s)', async (_label, lines) => {
    await handleOrganizationSubscriptionInvoice(
      buildSeatChangeInvoice(lines),
      buildSixSeatSubscription(),
      orgMetadata,
      logger
    );

    expect(creditService.addCredits).toHaveBeenCalledTimes(1);
    expect(creditService.addCredits).toHaveBeenCalledWith(
      expect.objectContaining({ ownerId: 'org_team', credits: 2 * 50000 }),
      expect.anything()
    );
  });

  it('skips a redelivered seat-increase invoice that was already credited', async () => {
    vi.mocked(creditTransactionRepository.findByPaymentIntentId).mockResolvedValueOnce({
      id: 'tx_prior',
    } as unknown as Awaited<ReturnType<typeof creditTransactionRepository.findByPaymentIntentId>>);

    await handleOrganizationSubscriptionInvoice(
      buildSeatChangeInvoice([
        { amount: -10000, quantity: 4 },
        { amount: 15000, quantity: 6 },
      ]),
      buildSixSeatSubscription(),
      orgMetadata,
      logger
    );

    expect(creditTransactionRepository.findByPaymentIntentId).toHaveBeenCalledWith('in_seats');
    expect(creditService.addCredits).not.toHaveBeenCalled();
  });
});

describe('resolveSeatChangeFromInvoice', () => {
  const invoiceWith = (lines: Array<{ amount: number; quantity: number | null }>) =>
    ({ lines: { data: lines } }) as unknown as Stripe.Invoice;

  it('reads old and new quantities from the proration lines, not the live subscription', () => {
    expect(
      resolveSeatChangeFromInvoice(
        invoiceWith([
          { amount: 15000, quantity: 6 },
          { amount: -10000, quantity: 4 },
        ]),
        9
      )
    ).toEqual({ previousQuantity: 4, currentQuantity: 6 });
  });

  it('falls back to the first line and the live quantity when there is no credit/charge pair', () => {
    expect(resolveSeatChangeFromInvoice(invoiceWith([{ amount: 15000, quantity: 5 }]), 5)).toEqual({
      previousQuantity: 5,
      currentQuantity: 5,
    });
  });
});

describe('handleUserSubscriptionInvoice — plan lookup', () => {
  const metadata = {
    userId: 'u1',
    stage: 'test',
    ownerType: SubscriptionOwnerType.User,
  } as any;

  const buildUserSubscription = (priceId: string): Stripe.Subscription =>
    ({
      id: 'sub_user_xyz',
      status: 'active',
      created: 1700000000,
      customer: 'cus_user',
      currency: 'usd',
      cancel_at_period_end: false,
      cancel_at: null,
      trial_end: 1700604800,
      items: {
        data: [
          {
            price: {
              id: priceId,
              product: `prod_for_${priceId}`,
              unit_amount: 2000,
              currency: 'usd',
              recurring: { interval: 'year', interval_count: 1 },
            },
            current_period_start: 1700000000,
            current_period_end: 1702592000,
          },
        ],
      },
    }) as unknown as Stripe.Subscription;

  beforeEach(() => {
    vi.clearAllMocks();
    (userRepository.findByStripeCustomerId as any).mockResolvedValue({ id: 'u1', email: 'owner@acme.com' });
    (subscriptionRepository.findByStripeSubscriptionId as any).mockResolvedValue(null);
    vi.mocked(subscriptionRepository.findNonTerminalSubscriptionsByOwner).mockResolvedValue([]);
    vi.mocked(subscriptionRepository.create).mockResolvedValue({ _id: 'row_new' } as never);
    vi.mocked(creditTransactionRepository.findByPaymentIntentId).mockResolvedValue(null);
  });

  it.each(['subscription_cycle', 'subscription_update'] as const)(
    'honors the persisted custom grant on %s',
    async billingReason => {
      vi.mocked(subscriptionRepository.findByStripeSubscriptionId).mockResolvedValue({
        customCreditsPerCycle: 75000,
      } as unknown as NonNullable<Awaited<ReturnType<typeof subscriptionRepository.findByStripeSubscriptionId>>>);

      await handleUserSubscriptionInvoice(
        { ...buildInvoice(), billing_reason: billingReason } as Stripe.Invoice,
        buildUserSubscription('price_test_professional'),
        metadata,
        logger
      );

      expect(subscriptionRepository.findByStripeSubscriptionId).toHaveBeenCalledWith('sub_user_xyz');
      expect(creditService.addCredits).toHaveBeenCalledWith(
        expect.objectContaining({ ownerId: 'u1', credits: 75000 }),
        expect.anything()
      );
    }
  );

  it('errors and counts a paid user invoice with no customer', async () => {
    await handleUserSubscriptionInvoice(
      { ...buildInvoice(), customer: null } as unknown as Stripe.Invoice,
      buildUserSubscription('price_test_professional'),
      metadata,
      logger
    );

    expect(logger.error).toHaveBeenCalledWith('Invoice without customer: in_test');
    expect(emitMetric).toHaveBeenCalledWith('Lumina5/Entitlements', 'EntitlementSkipped', 1, {
      reason: 'invoice_without_customer',
    });
    expect(userRepository.findByStripeCustomerId).not.toHaveBeenCalled();
    expect(creditService.addCredits).not.toHaveBeenCalled();
  });

  it('uses default credits when the persisted row has no override', async () => {
    await handleUserSubscriptionInvoice(
      { ...buildInvoice(), billing_reason: 'subscription_cycle' } as Stripe.Invoice,
      buildUserSubscription('price_test_professional'),
      metadata,
      logger
    );
    expect(creditService.addCredits).toHaveBeenCalledWith(
      expect.objectContaining({ credits: 50000 }),
      expect.anything()
    );
  });

  it('propagates an override lookup failure without issuing a default grant', async () => {
    vi.mocked(subscriptionRepository.findByStripeSubscriptionId).mockRejectedValueOnce(new Error('lookup failed'));
    await expect(
      handleUserSubscriptionInvoice(
        { ...buildInvoice(), billing_reason: 'subscription_cycle' } as Stripe.Invoice,
        buildUserSubscription('price_test_professional'),
        metadata,
        logger
      )
    ).rejects.toThrow('lookup failed');
    expect(creditService.addCredits).not.toHaveBeenCalled();
  });

  it.each([0, -1, NaN, Infinity])('rejects invalid persisted credits %s without granting', async credits => {
    vi.mocked(subscriptionRepository.findByStripeSubscriptionId).mockResolvedValue({
      customCreditsPerCycle: credits,
    } as unknown as NonNullable<Awaited<ReturnType<typeof subscriptionRepository.findByStripeSubscriptionId>>>);
    await expect(
      handleUserSubscriptionInvoice(
        { ...buildInvoice(), billing_reason: 'subscription_cycle' } as Stripe.Invoice,
        buildUserSubscription('price_test_professional'),
        metadata,
        logger
      )
    ).rejects.toThrow('Invalid cycle credits for subscription sub_user_xyz');
    expect(creditService.addCredits).not.toHaveBeenCalled();
  });

  it('skips duplicate invoices before the override lookup or another grant', async () => {
    vi.mocked(creditTransactionRepository.findByPaymentIntentId).mockResolvedValue({
      id: 'already-granted',
    } as unknown as NonNullable<Awaited<ReturnType<typeof creditTransactionRepository.findByPaymentIntentId>>>);
    await handleUserSubscriptionInvoice(
      { ...buildInvoice(), billing_reason: 'subscription_cycle' } as Stripe.Invoice,
      buildUserSubscription('price_test_professional'),
      metadata,
      logger
    );
    expect(subscriptionRepository.findByStripeSubscriptionId).not.toHaveBeenCalled();
    expect(creditService.addCredits).not.toHaveBeenCalled();
  });

  it('errors loudly and emits EntitlementSkipped when the price matches no plan — never a silent no-op', async () => {
    // Exact failure mode: with the NEXT_PUBLIC_STRIPE_PRICE_* env vars absent from the
    // Lambda env, every configured priceId is '' and no plan matches.
    await handleUserSubscriptionInvoice(buildInvoice(), buildUserSubscription('price_unknown_xyz'), metadata, logger);

    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('price_unknown_xyz'));
    expect(emitMetric).toHaveBeenCalledWith('Lumina5/Entitlements', 'EntitlementSkipped', 1, {
      reason: 'unknown_plan',
    });
    expect(subscriptionRepository.create).not.toHaveBeenCalled();
    expect(creditService.addCredits).not.toHaveBeenCalled();
  });

  it('creates the subscription and grants plan credits when the price matches a configured plan', async () => {
    // 'price_test_professional' comes from vitest.setup.ts (NEXT_PUBLIC_STRIPE_PRICE_PRO_TEST),
    // mirroring the price env vars now injected into the Lambda env via
    // DEFAULT_LAMBDA_ENVIRONMENT (infra/constants.ts).
    await handleUserSubscriptionInvoice(
      buildInvoice(),
      buildUserSubscription('price_test_professional'),
      metadata,
      logger
    );

    expect(subscriptionRepository.create).toHaveBeenCalledWith(
      expect.objectContaining({
        ownerType: SubscriptionOwnerType.User,
        ownerId: 'u1',
        subscriptionId: 'sub_user_xyz',
        priceId: 'price_test_professional',
        source: SubscriptionSource.Stripe,
        unitAmount: 2000,
        currency: 'usd',
        interval: 'year',
        intervalCount: 1,
        cancelAtPeriodEnd: false,
        cancelAt: null,
        trialEndsAt: new Date(1700604800 * 1000),
        stripeCustomerId: 'cus_user',
        lastSyncedAt: expect.any(Date),
      })
    );
    expect(creditService.addCredits).toHaveBeenCalledWith(
      expect.objectContaining({ credits: 50000, type: 'subscription' }),
      expect.anything()
    );
    expect(emitMetric).not.toHaveBeenCalled();
    expect(logger.error).not.toHaveBeenCalled();
    // No touches recorded at checkout: no acquisition field at all.
    expect((subscriptionRepository.create as any).mock.calls[0][0]).not.toHaveProperty('acquisition');
  });

  describe('credit cooldown', () => {
    const recentGrant = (minutesAgo: number) =>
      vi.mocked(userRepository.findByStripeCustomerId, { partial: true }).mockResolvedValue({
        id: 'u1',
        email: 'owner@acme.com',
        lastCreditGrantAt: new Date(Date.now() - minutesAgo * 60 * 1000),
      });

    it.each(['price_test_k2plus_monthly', 'price_test_k2plus_yearly'])(
      'grants %s inside the cooldown, and does not start one',
      async priceId => {
        recentGrant(5);
        await handleUserSubscriptionInvoice(buildInvoice(), buildUserSubscription(priceId), metadata, logger);

        expect(creditService.addCredits).toHaveBeenCalledWith(
          expect.objectContaining({ credits: 100 }),
          expect.anything()
        );
        expect(userRepository.update).not.toHaveBeenCalled();
      }
    );

    it('still blocks an ordinary plan inside the cooldown', async () => {
      recentGrant(5);
      await handleUserSubscriptionInvoice(
        buildInvoice(),
        buildUserSubscription('price_test_professional'),
        metadata,
        logger
      );

      expect(subscriptionRepository.create).toHaveBeenCalled();
      expect(creditService.addCredits).not.toHaveBeenCalled();
    });

    it('starts a cooldown for an ordinary plan', async () => {
      await handleUserSubscriptionInvoice(
        buildInvoice(),
        buildUserSubscription('price_test_professional'),
        metadata,
        logger
      );

      expect(userRepository.update).toHaveBeenCalledWith({ id: 'u1', lastCreditGrantAt: expect.any(Date) });
    });

    it.each(['price_test_k2plus_monthly', 'price_test_k2plus_yearly'])('grants a %s renewal', async priceId => {
      await handleUserSubscriptionInvoice(
        { ...buildInvoice(), billing_reason: 'subscription_cycle' } as Stripe.Invoice,
        buildUserSubscription(priceId),
        metadata,
        logger
      );

      expect(creditService.addCredits).toHaveBeenCalledWith(
        expect.objectContaining({ credits: 100 }),
        expect.anything()
      );
    });
  });

  it('stores the campaign touches checkout recorded on the new subscription row', async () => {
    const sub = {
      ...buildUserSubscription('price_test_professional'),
      metadata: {
        userId: 'u1',
        stage: 'test',
        ownerType: 'User',
        acq_first_source: 'widgets',
        acq_first_medium: 'teaser',
        acq_last_source: 'email',
      },
    } as unknown as Stripe.Subscription;

    await handleUserSubscriptionInvoice(buildInvoice(), sub, metadata, logger);

    expect(subscriptionRepository.create).toHaveBeenCalledWith(
      expect.objectContaining({
        acquisition: { firstTouch: { source: 'widgets', medium: 'teaser' }, lastTouch: { source: 'email' } },
      })
    );
  });

  describe('backstop', () => {
    const liveRow = (overrides: Record<string, unknown>) =>
      ({
        id: 'row_first',
        source: SubscriptionSource.Stripe,
        subscriptionId: 'sub_user_first',
        priceId: 'price_test_professional',
        status: 'active',
        ownerType: SubscriptionOwnerType.User,
        ownerId: 'u1',
        ...overrides,
      }) as unknown as Awaited<ReturnType<typeof subscriptionRepository.findNonTerminalSubscriptionsByOwner>>[number];

    it('falls back to rows when Stripe cannot be listed: flags a second live subscription in the same plan family, and still records it and grants', async () => {
      mockStripeList.mockRejectedValue(new Error('stripe down'));
      vi.mocked(subscriptionRepository.findNonTerminalSubscriptionsByOwner).mockResolvedValue([liveRow({})]);

      await handleUserSubscriptionInvoice(
        buildInvoice(),
        buildUserSubscription('price_test_professional'),
        metadata,
        logger
      );

      expect(subscriptionRepository.findNonTerminalSubscriptionsByOwner).toHaveBeenCalledWith(
        SubscriptionOwnerType.User,
        'u1'
      );
      expect(subscriptionRepository.create).toHaveBeenCalledWith(
        expect.objectContaining({ subscriptionId: 'sub_user_xyz', ownerId: 'u1' })
      );
      expect(creditService.addCredits).toHaveBeenCalledWith(
        expect.objectContaining({ ownerId: 'u1', credits: 50000 }),
        expect.anything()
      );
      expect(logger.error).toHaveBeenCalledWith(
        expect.stringContaining('Second live Stripe subscription sub_user_xyz'),
        expect.anything()
      );
      expect(emitMetric).toHaveBeenCalledWith(
        'Lumina5/Billing',
        'DuplicateLiveSubscription',
        1,
        { Stage: 'test' },
        'Count'
      );
      expect(billingMismatchRepository.upsertOpen).toHaveBeenCalledWith(
        {
          stripeSubscriptionId: 'sub_user_xyz',
          kind: 'duplicate_live',
          subscriptionRowId: 'row_new',
          ownerType: SubscriptionOwnerType.User,
          ownerId: 'u1',
          stripeCustomerId: 'cus_test',
          fields: [{ field: 'duplicateOf', mongo: null, stripe: 'sub_user_first' }],
          stripeStatus: 'active',
        },
        expect.any(Date)
      );
    });

    it.each([
      ['a row for this same subscription', { subscriptionId: 'sub_user_xyz' }],
      ['a comped row', { source: SubscriptionSource.AdminGrant }],
      ['a different product (a tier-less plan priced elsewhere)', { priceId: 'price_other_product' }],
    ])('does not flag %s in the row fallback', async (_label, overrides) => {
      mockStripeList.mockRejectedValue(new Error('stripe down'));
      vi.mocked(subscriptionRepository.findNonTerminalSubscriptionsByOwner).mockResolvedValue([liveRow(overrides)]);

      await handleUserSubscriptionInvoice(
        buildInvoice(),
        buildUserSubscription('price_test_professional'),
        metadata,
        logger
      );

      expect(subscriptionRepository.create).toHaveBeenCalledTimes(1);
      expect(billingMismatchRepository.upsertOpen).not.toHaveBeenCalled();
      expect(emitMetric).not.toHaveBeenCalled();
      expect(logger.error).not.toHaveBeenCalled();
    });

    it('does not flag the older subscription when its first payment arrives after a newer one already has a row', async () => {
      mockStripeList.mockResolvedValue({
        data: [
          listedSubscription('sub_user_xyz', 'price_test_professional', { created: 1700000000 }),
          listedSubscription('sub_user_first', 'price_test_professional', { created: 1800000000 }),
        ],
        has_more: false,
      });
      vi.mocked(subscriptionRepository.findNonTerminalSubscriptionsByOwner).mockResolvedValue([liveRow({})]);

      await handleUserSubscriptionInvoice(
        buildInvoice(),
        buildUserSubscription('price_test_professional'),
        metadata,
        logger
      );

      expect(subscriptionRepository.create).toHaveBeenCalledWith(
        expect.objectContaining({ subscriptionId: 'sub_user_xyz', ownerId: 'u1' })
      );
      expect(creditService.addCredits).toHaveBeenCalled();
      expect(billingMismatchRepository.upsertOpen).not.toHaveBeenCalled();
      expect(emitMetric).not.toHaveBeenCalled();
    });

    it('flags a live Stripe duplicate whose own row was never written, oldest first', async () => {
      mockStripeList.mockResolvedValue({
        data: [
          listedSubscription('sub_user_xyz', 'price_test_professional'),
          listedSubscription('sub_user_newer', 'price_test_professional', { created: 1650000000 }),
          listedSubscription('sub_user_rowless', 'price_test_professional'),
        ],
        has_more: false,
      });

      await handleUserSubscriptionInvoice(
        buildInvoice(),
        buildUserSubscription('price_test_professional'),
        metadata,
        logger
      );

      expect(subscriptionRepository.create).toHaveBeenCalledWith(
        expect.objectContaining({ subscriptionId: 'sub_user_xyz', ownerId: 'u1' })
      );
      expect(creditService.addCredits).toHaveBeenCalledWith(
        expect.objectContaining({ ownerId: 'u1', credits: 50000 }),
        expect.anything()
      );
      expect(emitMetric).toHaveBeenCalledWith(
        'Lumina5/Billing',
        'DuplicateLiveSubscription',
        1,
        { Stage: 'test' },
        'Count'
      );
      expect(billingMismatchRepository.upsertOpen).toHaveBeenCalledWith(
        expect.objectContaining({
          stripeSubscriptionId: 'sub_user_xyz',
          kind: 'duplicate_live',
          subscriptionRowId: 'row_new',
          fields: [{ field: 'duplicateOf', mongo: null, stripe: 'sub_user_rowless' }],
        }),
        expect.any(Date)
      );
    });

    it.each([
      ['newer than this one (the cron flags that one)', { created: 1800000000 }],
      ['canceled', { status: 'canceled' }],
      ['incomplete (never paid)', { status: 'incomplete' }],
      ['in another stage', { metadata: { stage: 'production' } }],
      ['for another product', { items: { data: [{ price: { id: 'price_other', product: 'prod_other' } }] } }],
    ])('does not flag a Stripe subscription that is %s', async (_label, overrides) => {
      mockStripeList.mockResolvedValue({
        data: [listedSubscription('sub_user_other', 'price_test_professional', overrides)],
        has_more: false,
      });

      await handleUserSubscriptionInvoice(
        buildInvoice(),
        buildUserSubscription('price_test_professional'),
        metadata,
        logger
      );

      expect(subscriptionRepository.create).toHaveBeenCalledTimes(1);
      expect(billingMismatchRepository.upsertOpen).not.toHaveBeenCalled();
      expect(emitMetric).not.toHaveBeenCalled();
    });

    it('does not carry a duplicate over from a transaction attempt that was retried', async () => {
      mockStripeList.mockRejectedValue(new Error('stripe down'));
      vi.mocked(subscriptionRepository.findNonTerminalSubscriptionsByOwner)
        .mockResolvedValueOnce([liveRow({})])
        .mockResolvedValueOnce([]);
      vi.mocked(withTransaction).mockImplementationOnce(async fn => {
        await fn().catch(() => undefined);
        return fn();
      });
      // The first attempt flags the duplicate, then aborts at the grant; the retry sees no duplicate.
      vi.mocked(creditService.addCredits).mockRejectedValueOnce(new Error('TransientTransactionError'));

      await handleUserSubscriptionInvoice(
        buildInvoice(),
        buildUserSubscription('price_test_professional'),
        metadata,
        logger
      );

      expect(subscriptionRepository.create).toHaveBeenCalledTimes(2);
      expect(billingMismatchRepository.upsertOpen).not.toHaveBeenCalled();
      expect(emitMetric).not.toHaveBeenCalled();
    });

    it('still records and grants when Stripe cannot be listed, leaving the duplicate to the nightly run', async () => {
      mockStripeList.mockRejectedValue(new Error('stripe down'));

      await handleUserSubscriptionInvoice(
        buildInvoice(),
        buildUserSubscription('price_test_professional'),
        metadata,
        logger
      );

      expect(subscriptionRepository.create).toHaveBeenCalledTimes(1);
      expect(creditService.addCredits).toHaveBeenCalled();
      expect(billingMismatchRepository.upsertOpen).not.toHaveBeenCalled();
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining('Could not list Stripe subscriptions'),
        expect.anything()
      );
    });

    it('still grants a renewal with no row, and records it as an orphan like the reconciliation does', async () => {
      const sub = {
        ...buildUserSubscription('price_test_professional'),
        metadata: { userId: 'u1', stage: 'test', ownerType: 'User' },
      } as unknown as Stripe.Subscription;

      await handleUserSubscriptionInvoice(
        { ...buildInvoice(), billing_reason: 'subscription_cycle' } as Stripe.Invoice,
        sub,
        metadata,
        logger
      );

      expect(creditService.addCredits).toHaveBeenCalledWith(
        expect.objectContaining({ ownerId: 'u1', credits: 50000 }),
        expect.anything()
      );
      expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('has no Subscription row'));
      expect(emitMetric).toHaveBeenCalledWith('Lumina5/Billing', 'RenewalWithoutRow', 1, { Stage: 'test' }, 'Count');
      // Only a first payment can open a duplicate; a renewal does not read Stripe.
      expect(mockStripeList).not.toHaveBeenCalled();
      expect(billingMismatchRepository.upsertOpen).toHaveBeenCalledWith(
        {
          stripeSubscriptionId: 'sub_user_xyz',
          kind: 'orphan_stripe',
          subscriptionRowId: null,
          ownerType: 'User',
          ownerId: 'u1',
          fields: [],
          stripeStatus: 'active',
        },
        expect.any(Date)
      );
    });

    it('does not flag a renewal whose row exists', async () => {
      vi.mocked(subscriptionRepository.findByStripeSubscriptionId).mockResolvedValue({
        id: 'row_user',
      } as unknown as NonNullable<Awaited<ReturnType<typeof subscriptionRepository.findByStripeSubscriptionId>>>);

      await handleUserSubscriptionInvoice(
        { ...buildInvoice(), billing_reason: 'subscription_cycle' } as Stripe.Invoice,
        buildUserSubscription('price_test_professional'),
        metadata,
        logger
      );

      expect(creditService.addCredits).toHaveBeenCalledTimes(1);
      expect(billingMismatchRepository.upsertOpen).not.toHaveBeenCalled();
      expect(emitMetric).not.toHaveBeenCalled();
    });

    it('does not list Stripe subscriptions for a replayed first payment whose row exists', async () => {
      vi.mocked(subscriptionRepository.findByStripeSubscriptionId).mockResolvedValue({
        id: 'row_user',
      } as unknown as NonNullable<Awaited<ReturnType<typeof subscriptionRepository.findByStripeSubscriptionId>>>);

      await handleUserSubscriptionInvoice(
        buildInvoice(),
        buildUserSubscription('price_test_professional'),
        metadata,
        logger
      );

      expect(mockStripeList).not.toHaveBeenCalled();
      expect(subscriptionRepository.create).not.toHaveBeenCalled();
    });

    it('throws on a first payment whose customer matches no user, before writing anything', async () => {
      vi.mocked(userRepository.findByStripeCustomerId).mockResolvedValue(null);

      await expect(
        handleUserSubscriptionInvoice(
          buildInvoice(),
          buildUserSubscription('price_test_professional'),
          metadata,
          logger
        )
      ).rejects.toThrow('No user with Stripe customer cus_test');

      expect(subscriptionRepository.create).not.toHaveBeenCalled();
      expect(creditService.addCredits).not.toHaveBeenCalled();
      expect(billingMismatchRepository.upsertOpen).not.toHaveBeenCalled();
    });

    it('errors without throwing on a renewal whose customer matches no user', async () => {
      vi.mocked(userRepository.findByStripeCustomerId).mockResolvedValue(null);

      await handleUserSubscriptionInvoice(
        { ...buildInvoice(), billing_reason: 'subscription_cycle' } as Stripe.Invoice,
        buildUserSubscription('price_test_professional'),
        metadata,
        logger
      );

      expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('No user with Stripe customer cus_test'));
      expect(emitMetric).toHaveBeenCalledWith('Lumina5/Entitlements', 'EntitlementSkipped', 1, {
        reason: 'user_not_found',
      });
      expect(creditService.addCredits).not.toHaveBeenCalled();
    });

    it('records the finding even when the finding write fails, without failing the committed invoice', async () => {
      mockStripeList.mockResolvedValue({
        data: [listedSubscription('sub_user_first', 'price_test_professional')],
        has_more: false,
      });
      vi.mocked(billingMismatchRepository.upsertOpen).mockRejectedValueOnce(new Error('mongo down'));

      await expect(
        handleUserSubscriptionInvoice(
          buildInvoice(),
          buildUserSubscription('price_test_professional'),
          metadata,
          logger
        )
      ).resolves.toBeUndefined();

      expect(emitMetric).toHaveBeenCalledWith(
        'Lumina5/Billing',
        'DuplicateLiveSubscription',
        1,
        { Stage: 'test' },
        'Count'
      );
      expect(logger.error).toHaveBeenCalledWith(
        expect.stringContaining('Could not record the duplicate_live finding'),
        expect.anything()
      );
    });
  });

  it('applies the plan storage limit to the user on the first payment', async () => {
    const sub = buildUserSubscription('price_test_professional');

    await handleUserSubscriptionInvoice(buildInvoice(), sub, metadata, logger);

    expect(mockApplyPlanStorageLimit).toHaveBeenCalledWith(sub, 'u1', logger);
  });

  it('leaves the plan storage limit to the update event on a renewal', async () => {
    await handleUserSubscriptionInvoice(
      { ...buildInvoice(), billing_reason: 'subscription_cycle' } as Stripe.Invoice,
      buildUserSubscription('price_test_professional'),
      metadata,
      logger
    );

    expect(mockApplyPlanStorageLimit).not.toHaveBeenCalled();
  });
});

describe('handleOrganizationSubscriptionInvoice - configured credits per seat', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getTeamPlanSettings).mockResolvedValueOnce({ minSeats: 4, maxSeats: 100, creditsPerSeat: 1234 });
    vi.mocked(organizationRepository.findByStripeCustomerId).mockResolvedValue({
      id: 'org_team',
      name: 'Team',
      users: [],
    } as unknown as Awaited<ReturnType<typeof organizationRepository.findByStripeCustomerId>>);
  });

  it('grants renewal credits from the teamPlanCreditsPerSeat setting, not the constant', async () => {
    const invoice = { ...buildInvoice(), billing_reason: 'subscription_cycle' } as Stripe.Invoice;
    const metadata = {
      userId: 'u1',
      stage: 'test',
      ownerType: SubscriptionOwnerType.Organization,
      organizationId: 'org_team',
    } as unknown as Parameters<typeof handleOrganizationSubscriptionInvoice>[2];

    await handleOrganizationSubscriptionInvoice(invoice, buildSubscription(), metadata, logger);

    expect(creditService.addCredits).toHaveBeenCalledWith(
      expect.objectContaining({ ownerId: 'org_team', credits: 4 * 1234 }),
      expect.anything()
    );
  });

  it('caps renewal credits on an invoice a 100%-off coupon comped, and exempts a paid one', async () => {
    const metadata = {
      userId: 'u1',
      stage: 'test',
      ownerType: SubscriptionOwnerType.Organization,
      organizationId: 'org_team',
    } as unknown as Parameters<typeof handleOrganizationSubscriptionInvoice>[2];
    const comped = {
      ...buildInvoice(),
      billing_reason: 'subscription_cycle',
      total: 0,
      total_discount_amounts: [{ amount: 9600, discount: 'di_comp' }],
    } as unknown as Stripe.Invoice;

    await handleOrganizationSubscriptionInvoice(comped, buildSubscription(), metadata, logger);
    expect(vi.mocked(creditService.addCredits).mock.calls.at(-1)?.[1]).toMatchObject({ balanceCap: 'enforce' });

    vi.mocked(getTeamPlanSettings).mockResolvedValueOnce({ minSeats: 4, maxSeats: 100, creditsPerSeat: 1234 });
    const paid = {
      ...buildInvoice(),
      id: 'in_paid',
      billing_reason: 'subscription_cycle',
      total: 9600,
    } as Stripe.Invoice;
    await handleOrganizationSubscriptionInvoice(paid, buildSubscription(), metadata, logger);
    expect(vi.mocked(creditService.addCredits).mock.calls.at(-1)?.[1]).toMatchObject({ balanceCap: 'exempt' });
  });
});
