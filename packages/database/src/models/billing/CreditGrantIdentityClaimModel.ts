import '../../registerMongoosePlugins';
import mongoose, { Schema, model } from 'mongoose';
import { assertUniqueIndexes } from '../../utils/uniqueIndexes';

export interface ICreditGrantIdentityClaim {
  identityDigest: string;
  ownerId: string;
  transactionId: string;
}

const CreditGrantIdentityClaimSchema = new Schema<ICreditGrantIdentityClaim>(
  {
    identityDigest: { type: String, required: true, immutable: true, match: /^[a-f0-9]{64}$/ },
    ownerId: { type: String, required: true, immutable: true },
    transactionId: { type: String, required: true, immutable: true },
  },
  { timestamps: true, strict: 'throw' }
);

CreditGrantIdentityClaimSchema.index({ identityDigest: 1 }, { unique: true });
CreditGrantIdentityClaimSchema.index({ ownerId: 1 }, { unique: true });
CreditGrantIdentityClaimSchema.index({ transactionId: 1 }, { unique: true });

export const CreditGrantIdentityClaim: mongoose.Model<ICreditGrantIdentityClaim> =
  (mongoose.models.CreditGrantIdentityClaim as mongoose.Model<ICreditGrantIdentityClaim> | undefined) ??
  model<ICreditGrantIdentityClaim>('CreditGrantIdentityClaim', CreditGrantIdentityClaimSchema);

/**
 * Persistence only: callers must validate identity evidence before claiming, and post through an
 * idempotent grant engine afterward. Use one stable transactionId across reasons and variants.
 * Claims never expire or release: a failed posting must resume the same grant, not free the identity.
 * identityDigest is a server-generated keyed digest, with a stable provider/environment domain.
 */
export async function claimCreditGrantIdentity(claim: ICreditGrantIdentityClaim): Promise<boolean> {
  const binding: ICreditGrantIdentityClaim = {
    identityDigest: claim.identityDigest,
    ownerId: claim.ownerId,
    transactionId: claim.transactionId,
  };
  await new CreditGrantIdentityClaim(binding).validate();
  await assertUniqueIndexes(CreditGrantIdentityClaim, [{ identityDigest: 1 }, { ownerId: 1 }, { transactionId: 1 }], {
    forbidTtl: true,
  });
  try {
    await CreditGrantIdentityClaim.create(binding);
    return true;
  } catch (error) {
    if (typeof error !== 'object' || error === null || !('code' in error) || error.code !== 11000) {
      throw error;
    }
  }
  return (await CreditGrantIdentityClaim.exists(binding)) !== null;
}
