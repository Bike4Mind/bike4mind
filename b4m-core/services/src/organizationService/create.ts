import {
  IOrganizationDocument,
  IOrganizationRepository,
  IUserDocument,
  IUserRepository,
  ConflictError,
  secureParameters,
  NotFoundError,
} from '@bike4mind/common';
import { z } from 'zod';

const createSchema = z.object({
  name: z.string(),
  personal: z.boolean().prefault(false),
  seats: z.number().prefault(1),
  stripeCustomerId: z.string().nullable(),
  billingOwnerId: z.string().optional(), // Optional billing owner (defaults to user if not provided)
});

type CreateParameters = z.infer<typeof createSchema>;

interface CreateAdapters {
  db: {
    organizations: IOrganizationRepository;
    users: Pick<IUserRepository, 'findById' | 'fillPayerOnJoin'>;
  };
  logger?: { error: (message: string) => void };
}

export const create = async (user: IUserDocument, params: CreateParameters, adapters: CreateAdapters) => {
  const validatedParams = secureParameters(params, createSchema);

  // Determine the billing owner (userId)
  const billingOwnerId = validatedParams.billingOwnerId ?? user.id;

  // Resolve the billing owner up front so the seeded `userDetails` row (and the saved
  // payer below) both describe the OWNER, not the acting caller: on an on-behalf create
  // (`POST /api/organizations` with an explicit `billingOwnerId`) the admin issuing the call
  // is not the member whose usage the org tracks. A provided-but-unresolvable owner is a broken
  // request - the org's `userId` would point at a non-existent user - so fail loudly.
  const owner = billingOwnerId === user.id ? user : await adapters.db.users.findById(billingOwnerId);
  if (!owner) {
    throw new NotFoundError(`Billing owner ${billingOwnerId} not found`);
  }

  if (owner.deletion?.scheduledFor) {
    throw new ConflictError('An account scheduled for deletion cannot own a new organization.');
  }

  const buildOrganization: Omit<IOrganizationDocument, 'id'> = {
    ...validatedParams,

    /**
     * Set Default Values
     */
    userId: billingOwnerId, // Use billingOwnerId if provided, otherwise default to user
    // Org-groups (#1172): a new org starts with no group types and no appointed admins (fail-closed).
    allowedGroupTypes: [],
    adminUserIds: [],
    billingManagerUserIds: [],
    users: [],
    seats: validatedParams.seats,
    // Records the acting caller's email (the human who issued the create), deliberately NOT the
    // billing owner used for `userId`/`userDetails` above: on an on-behalf create this is the admin
    // to reach about the request, while usage/billing tracks the owner.
    billingContact: user.email!,
    // Seed the credit side-table for the billing OWNER (not the acting caller), so an on-behalf
    // create tracks the member the org actually bills. Keep in sync with `users[]` at every grant
    // point (see `ensureUserDetails`).
    userDetails: [
      {
        id: owner.id,
        email: owner.email ?? owner.username,
        name: owner.name,
        usedCredits: 0,
        lastCreditUsedAt: null,
      },
    ],
    description: '',
    currentCredits: 0,
    groups: [],
    isGlobalRead: false,
    isGlobalWrite: false,
    createdAt: new Date(),
    updatedAt: new Date(),
  };

  const organization = await adapters.db.organizations.create(buildOrganization);

  // The new organization pays for its owner only when nobody else does and they never chose (#1428):
  // its balance starts at 0 and never falls back to personal credits.
  // Not fatal: the organization is already committed, with no surrounding transaction at every call site.
  try {
    await adapters.db.users.fillPayerOnJoin(owner.id, organization.id);
  } catch (error) {
    (adapters.logger ?? console).error(
      `Organization ${organization.id} created but failed to set the saved payer for owner ${owner.id}: ${error}`
    );
  }

  return organization;
};
