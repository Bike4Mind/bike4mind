import '../../registerMongoosePlugins';
import mongoose from 'mongoose';
import { softDeletePlugin } from '../../utils/mongo';
import {
  API_KEY_EXPOSURE_CEILINGS,
  ApiKeyCapPool,
  type ApiKeyScopeValue,
  ApiKeyStoredSecret,
  ApiKeyStatus,
  isWellFormedApiKeyScope,
  CreditHolderType,
  IEmbedBranding,
  IUserApiKeyDocument,
  IUserApiKeyModerationException,
  IUserApiKeyRateLimit,
  IUserApiKeyRepository,
  LegacyApiKeyCandidatePage,
  LegacyApiKeyCandidateQuery,
  MODERATION_EXCEPTION_CATEGORIES,
  type MonthlySpendMeter,
  monthlySpendPeriod,
  NotFoundError,
  OrgApiKeyGrant,
  PAYER_STANDINGS,
  type UserApiKeySpendState,
} from '@bike4mind/common';
import BaseRepository from '@bike4mind/db-core';
import { decryptAtRest, encryptAtRest } from '@bike4mind/utils/security';

interface IUserApiKeyModel extends mongoose.Model<IUserApiKeyDocument> {}

class UserApiKeyRepository extends BaseRepository<IUserApiKeyDocument> implements IUserApiKeyRepository {
  constructor(model: IUserApiKeyModel) {
    super(model);
  }

  findByKeyPrefix(keyPrefix: string) {
    return this.model.findOne({ keyPrefix, status: ApiKeyStatus.ACTIVE }).exec();
  }

  findByUserId(userId: string) {
    return this.model.find({ userId }).sort({ createdAt: -1 }).exec();
  }

  async findFirstCreatedAtByUserId(userId: string): Promise<Date | null> {
    const [first] = await this.model
      .find({ userId }, { createdAt: 1 })
      .setOptions({ includeDeleted: true })
      .sort({ createdAt: 1 })
      .limit(1)
      .lean<{ createdAt?: Date }[]>()
      .exec();
    return first?.createdAt ?? null;
  }

  async countCreatedByUserIds(userIds: string[]): Promise<Record<string, number>> {
    if (userIds.length === 0) return {};
    // aggregate skips the soft-delete filter, so deleted keys count as created.
    const rows = await this.model.aggregate<{ _id: string; count: number }>([
      { $match: { userId: { $in: userIds } } },
      { $group: { _id: '$userId', count: { $sum: 1 } } },
    ]);
    return Object.fromEntries(rows.map(row => [String(row._id), row.count]));
  }

  /** Unexpired active keys per user, across every pool; users with none are absent. */
  async countActiveByUserIds(userIds: string[]): Promise<Record<string, number>> {
    if (userIds.length === 0) return {};
    const rows = await this.model.aggregate<{ _id: string; count: number }>([
      {
        $match: {
          userId: { $in: userIds },
          status: ApiKeyStatus.ACTIVE,
          // aggregate skips the soft-delete filter, so it is repeated here.
          deletedAt: null,
          $or: [{ expiresAt: { $gt: new Date() } }, { expiresAt: null }],
        },
      },
      { $group: { _id: '$userId', count: { $sum: 1 } } },
    ]);
    return Object.fromEntries(rows.map(row => [String(row._id), row.count]));
  }

  /**
   * The latest use of any key each user ever made, revoked and deleted keys included; users whose keys
   * were never used are absent.
   */
  async lastUsedAtByUserIds(userIds: string[]): Promise<Record<string, Date>> {
    if (userIds.length === 0) return {};
    const rows = await this.model.aggregate<{ _id: string; lastUsedAt: Date | null }>([
      { $match: { userId: { $in: userIds }, lastUsedAt: { $ne: null } } },
      { $group: { _id: '$userId', lastUsedAt: { $max: '$lastUsedAt' } } },
    ]);
    return Object.fromEntries(
      rows.flatMap(row => (row.lastUsedAt ? [[String(row._id), row.lastUsedAt] as const] : []))
    );
  }

  async findLegacyCandidatesPage({
    createdBefore,
    usedSince,
    excludeScopes,
    skip,
    limit,
  }: LegacyApiKeyCandidateQuery): Promise<LegacyApiKeyCandidatePage> {
    const now = new Date();
    const filter: mongoose.QueryFilter<IUserApiKeyDocument> = {
      status: ApiKeyStatus.ACTIVE,
      // Explicit because countDocuments and aggregate skip the soft-delete filter.
      deletedAt: null,
      lastUsedAt: { $gte: usedSince },
      ...(createdBefore ? { createdAt: { $lt: createdBefore } } : {}),
      scopes: { $nin: [...excludeScopes] },
      'metadata.createdFrom': { $ne: 'oauth-exchange' },
      explicitScopeOnly: { $ne: true },
      $or: [{ expiresAt: { $gt: now } }, { expiresAt: null }],
    };
    const [keys, total, owners] = await Promise.all([
      this.model.find(filter).sort({ lastUsedAt: -1, _id: -1 }).skip(skip).limit(limit).exec(),
      this.model.countDocuments(filter).exec(),
      this.model.aggregate<{ count: number }>([
        { $match: filter },
        { $group: { _id: '$userId' } },
        { $count: 'count' },
      ]),
    ]);
    return { keys, total, ownerCount: owners[0]?.count ?? 0 };
  }

  findByUserIdAndId(userId: string, id: string) {
    return this.model.findOne({ _id: id, userId }).exec();
  }

  // Must stay a per-path $set (never a whole-subdoc $set), or it would clobber
  // usage.totalSpendCredits, which only incrementSpend may write.
  async updateUsage(id: string, usage: Partial<IUserApiKeyDocument['usage']>) {
    await this.model.updateOne(
      { _id: id },
      {
        $set: {
          'usage.totalRequests': usage.totalRequests,
          'usage.totalTokens': usage.totalTokens,
          'usage.lastRequest': usage.lastRequest,
          'usage.requestsToday': usage.requestsToday,
          'usage.requestsThisMinute': usage.requestsThisMinute,
        },
      }
    );
  }

  async incrementSpend(id: string, credits: number, period: string = monthlySpendPeriod(new Date())) {
    // Reject NaN/Infinity/<=0: $inc coerces NaN to 0 silently, and a negative
    // amount would corrupt the accumulator. Atomic $inc is safe under
    // concurrent streams (no read-modify-write).
    if (!Number.isFinite(credits) || credits <= 0) return;
    const lifetime = { 'usage.totalSpendCredits': credits };
    // Two guarded writes instead of a read: add to this month's meter, else replace an older month's.
    // A second pass covers a concurrent writer rolling the meter over between the two.
    // The rollover only replaces an older month (or no meter), so a writer that read the clock just before
    // UTC midnight can never wipe a meter another writer already rolled forward.
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const sameMonth = await this.model.updateOne(
        { _id: id, 'usage.monthSpend.period': period },
        { $inc: { ...lifetime, 'usage.monthSpend.credits': credits } },
        { runValidators: true }
      );
      if (sameMonth.matchedCount > 0) return;
      const rolledOver = await this.model.updateOne(
        { _id: id, 'usage.monthSpend.period': { $not: { $gte: period } } },
        { $inc: lifetime, $set: { 'usage.monthSpend': { period, credits } satisfies MonthlySpendMeter } },
        { runValidators: true }
      );
      if (rolledOver.matchedCount > 0) return;
    }
    // A charge stamped with a month the meter has already left still counts toward the lifetime total.
    await this.model.updateOne({ _id: id }, { $inc: lifetime }, { runValidators: true });
  }

  async findSpendState(id: string): Promise<UserApiKeySpendState | null> {
    const key = await this.model
      .findById(id)
      .select('userId name monthlySpendCap usage.monthSpend metadata.createdFrom metadata.oauthClientId')
      .lean<
        Pick<IUserApiKeyDocument, 'userId' | 'name' | 'monthlySpendCap'> & {
          usage?: { monthSpend?: MonthlySpendMeter };
          metadata?: { createdFrom?: string; oauthClientId?: string };
        }
      >()
      .exec();
    if (!key) return null;
    const oauthClientId = key.metadata?.createdFrom === 'oauth-exchange' ? key.metadata.oauthClientId : undefined;
    return {
      userId: key.userId,
      name: key.name,
      ...(key.monthlySpendCap !== undefined && key.monthlySpendCap !== null
        ? { monthlySpendCap: key.monthlySpendCap }
        : {}),
      ...(key.usage?.monthSpend ? { monthSpend: key.usage.monthSpend } : {}),
      ...(oauthClientId ? { oauthClientId } : {}),
    };
  }

  async setMonthlySpendCap(id: string, monthlySpendCap: number | null) {
    await this.model.updateOne(
      { _id: id },
      monthlySpendCap === null ? { $unset: { monthlySpendCap: 1 } } : { $set: { monthlySpendCap } },
      { runValidators: true }
    );
  }

  async setSpendCap(id: string, spendCap: number | null) {
    // null clears via $unset so the field goes truly absent ("uncapped"), never
    // null - the gate distinguishes absent from a present 0.
    await this.model.updateOne({ _id: id }, spendCap === null ? { $unset: { spendCap: 1 } } : { $set: { spendCap } });
  }

  async setModerationException(id: string, exception: IUserApiKeyModerationException | null) {
    const result = await this.model.updateOne(
      { _id: id, deletedAt: null },
      exception === null ? { $unset: { moderationException: 1 } } : { $set: { moderationException: exception } },
      { runValidators: true }
    );
    if (result.matchedCount === 0) throw new NotFoundError('API key not found');
  }

  async findModerationException(id: string) {
    const key = await this.model
      .findById(id)
      .select('+moderationException userId status expiresAt')
      .lean<Pick<IUserApiKeyDocument, 'moderationException' | 'userId' | 'status' | 'expiresAt'>>()
      .exec();
    if (!key?.moderationException) return null;
    return {
      userId: key.userId,
      status: key.status,
      expiresAt: key.expiresAt,
      moderationException: key.moderationException,
    };
  }

  // Per-path $set (not a whole-subdoc $set) to stay consistent with updateUsage
  // and to leave any future sibling under rateLimit untouched.
  async setRateLimit(id: string, rateLimit: IUserApiKeyRateLimit) {
    await this.model.updateOne(
      { _id: id },
      {
        $set: {
          'rateLimit.requestsPerMinute': rateLimit.requestsPerMinute,
          'rateLimit.requestsPerDay': rateLimit.requestsPerDay,
        },
      }
    );
  }

  /** Add or remove one scope in place. Admin flows only: it bypasses the mint-time scope rules. */
  async setScopeHeld(id: string, scope: ApiKeyScopeValue, held: boolean) {
    await this.model.updateOne({ _id: id }, held ? { $addToSet: { scopes: scope } } : { $pull: { scopes: scope } });
  }

  async resetSpend(id: string) {
    await this.model.updateOne({ _id: id }, { $set: { 'usage.totalSpendCredits': 0 } });
  }

  async updateLastUsed(id: string) {
    await this.model.updateOne(
      { _id: id },
      {
        $set: { lastUsedAt: new Date() },
      }
    );
  }

  // Both lazy heals below run after validation, so they are conditioned on the secret it matched:
  // if a rotation committed in between, the filter misses and nothing is written.
  async setKeyDigest(id: string, keyDigest: string, expectedKeyHash: string) {
    await this.model.updateOne(
      { _id: id, keyHash: expectedKeyHash, keyDigest: { $in: [null, ''] } },
      { $set: { keyDigest } }
    );
  }

  async healKeyPrefix(id: string, keyPrefix: string, matchedSecret: ApiKeyStoredSecret) {
    // An undefined guard value would serialize as null and match every doc lacking that field.
    const guardValues = Object.values(matchedSecret);
    if (guardValues.length !== 1 || typeof guardValues[0] !== 'string' || guardValues[0] === '') {
      throw new Error('healKeyPrefix requires exactly one non-empty stored secret to guard on');
    }
    await this.model.updateOne({ _id: id, ...matchedSecret }, { $set: { keyPrefix } });
  }

  findActiveByKeyPrefix(keyPrefix: string) {
    return this.model
      .findOne({
        keyPrefix,
        status: ApiKeyStatus.ACTIVE,
        $or: [{ expiresAt: { $gt: new Date() } }, { expiresAt: null }],
      })
      .exec();
  }

  findExpiringExplicitScopeOnly(now: Date, until: Date) {
    return this.model
      .find({
        explicitScopeOnly: true,
        status: ApiKeyStatus.ACTIVE,
        expiresAt: { $gt: now, $lte: until },
        expiryReminderSentAt: null,
      })
      .exec();
  }

  async claimExpiryReminder(
    id: string,
    claimedAt: Date,
    expectedExpiresAt: Date,
    expectedUserId: string
  ): Promise<boolean> {
    const result = await this.model.updateOne(
      {
        _id: id,
        userId: expectedUserId,
        explicitScopeOnly: true,
        status: ApiKeyStatus.ACTIVE,
        // Keep the selected window and recipient valid across renewal, revocation or holder rotation.
        expiresAt: { $eq: expectedExpiresAt, $gt: claimedAt },
        expiryReminderSentAt: null,
      },
      { $set: { expiryReminderSentAt: claimedAt } },
      { runValidators: true }
    );
    return result.modifiedCount === 1;
  }

  async releaseExpiryReminder(id: string, claimedAt: Date): Promise<void> {
    await this.model.updateOne(
      { _id: id, expiryReminderSentAt: claimedAt },
      { $unset: { expiryReminderSentAt: 1 } },
      { runValidators: true }
    );
  }

  // Capped like findDisabledByKeyPrefix: this runs only after auth has already failed.
  findExpiredExplicitScopeOnlyByKeyPrefix(keyPrefix: string) {
    return this.model
      .find({
        keyPrefix,
        explicitScopeOnly: true,
        status: ApiKeyStatus.ACTIVE,
        expiresAt: { $lte: new Date() },
      })
      .limit(5)
      .exec();
  }

  // Only keys disabled in bulk. Capped because this runs after auth fails and prefix collisions are rare.
  findDisabledByKeyPrefix(keyPrefix: string) {
    return this.model
      .find({ keyPrefix, status: ApiKeyStatus.DISABLED, revokedBy: { $exists: false } })
      .limit(5)
      .exec();
  }

  // Bulk deactivation has no human actor, so it stamps revokedAt without revokedBy.
  // Scoped to keys actually transitioning: re-running must not reset an existing
  // timestamp, and keys disabled before this field existed must not get a fabricated one.
  async deactivateAllByUserId(userId: string) {
    await this.model.updateMany(
      { userId, status: { $ne: ApiKeyStatus.DISABLED } },
      {
        $set: { status: ApiKeyStatus.DISABLED, revokedAt: new Date() },
      }
    );
  }

  // Status-filtered in the same write, not checked on a prior read, so a re-revoke or a revoke
  // racing deactivateAllByUserId keeps the first audit stamp instead of overwriting it. True when
  // this call revoked it.
  async revokeIfNotDisabled(id: string, revokedBy: string, revokedReason?: string): Promise<boolean> {
    const result = await this.model.updateOne(
      { _id: id, status: { $ne: ApiKeyStatus.DISABLED } },
      {
        $set: {
          status: ApiKeyStatus.DISABLED,
          revokedAt: new Date(),
          revokedBy,
          ...(revokedReason ? { revokedReason } : {}),
        },
      }
    );
    return result.modifiedCount === 1;
  }

  /**
   * Undoes a revoke: ACTIVE again and the revoke stamps cleared, only while the key is still
   * DISABLED by `revokedBy` at or after `revokedSince` and has not expired. The conditions ride the
   * same write, so two concurrent restores cannot both succeed. True when this call restored it.
   */
  async restoreRevoked(id: string, revokedBy: string, revokedSince: Date): Promise<boolean> {
    const result = await this.model.updateOne(
      {
        _id: id,
        status: ApiKeyStatus.DISABLED,
        revokedBy,
        revokedAt: { $gte: revokedSince },
        $or: [{ expiresAt: { $gt: new Date() } }, { expiresAt: null }],
      },
      { $set: { status: ApiKeyStatus.ACTIVE }, $unset: { revokedAt: 1, revokedBy: 1, revokedReason: 1 } }
    );
    return result.modifiedCount === 1;
  }

  /**
   * Disables every key of the user that is not already DISABLED, stamping the actor and the bulk batch,
   * and returns the keys it flipped with their prior status so `reactivateByIds` can put them back.
   */
  async revokeLiveByUserId(
    userId: string,
    { revokedBy, revokedReason, batchId }: { revokedBy: string; revokedReason: string; batchId: string }
  ): Promise<{ id: string; status: ApiKeyStatus }[]> {
    const live = await this.model
      .find({ userId, status: { $ne: ApiKeyStatus.DISABLED } })
      .select('_id status')
      .lean<{ _id: unknown; status: ApiKeyStatus }[]>();
    if (live.length === 0) return [];
    await this.model.updateMany(
      { _id: { $in: live.map(key => key._id) }, status: { $ne: ApiKeyStatus.DISABLED } },
      {
        $set: {
          status: ApiKeyStatus.DISABLED,
          revokedAt: new Date(),
          revokedBy,
          revokedReason,
          revokedBatchId: batchId,
        },
      }
    );
    return live.map(key => ({ id: String(key._id), status: key.status }));
  }

  /**
   * Disables the member's live keys billed to this org when their membership ends. Personal
   * (User-billed) keys, legacy rows with no billingOwnerType, and embed keys (bound to an agent;
   * they serve the org's embedded widget, not the member) are left alone. No batch id: a
   * removal is not undoable, so these must not be restorable through `reactivateByIds`.
   * Returns the selected live ids. Call within withTransaction when these ids are used as an
   * exact audit receipt, so a concurrent revocation retries the read and write together.
   */
  // Keep the selection in sync with orgBilledKeyFilter in b4m-core/services/src/organizationService/offboardingScope.ts.
  async revokeLiveOrgBilledByUserId(
    userId: string,
    organizationId: string,
    { revokedBy, revokedReason }: { revokedBy: string; revokedReason: string }
  ): Promise<string[]> {
    const filter: mongoose.QueryFilter<IUserApiKeyDocument> = {
      userId,
      organizationId,
      billingOwnerType: CreditHolderType.Organization,
      status: { $ne: ApiKeyStatus.DISABLED },
      agentId: null,
    };
    const live = await this.model.find(filter).select('_id').lean<{ _id: unknown }[]>();
    if (live.length === 0) return [];
    const ids = live.map(key => key._id);
    await this.model.updateMany(
      { ...filter, _id: { $in: ids } },
      { $set: { status: ApiKeyStatus.DISABLED, revokedAt: new Date(), revokedBy, revokedReason } }
    );
    return ids.map(String);
  }

  // No batch id: a client deactivation is not undone key by key, and the spoke re-mints after reactivation.
  // Keys a bulk suspend already disabled lose their batch id so that suspend's undo cannot revive them.
  async revokeLiveExchangeKeysByOAuthClientId(
    oauthClientId: string,
    { revokedBy, revokedReason }: { revokedBy: string; revokedReason: string }
  ): Promise<{ revokedCount: number; keyIds: string[] }> {
    const scope = { 'metadata.createdFrom': 'oauth-exchange' as const, 'metadata.oauthClientId': oauthClientId };
    const revokedAt = new Date();
    const result = await this.model.updateMany(
      { ...scope, status: { $ne: ApiKeyStatus.DISABLED } },
      { $set: { status: ApiKeyStatus.DISABLED, revokedAt, revokedBy, revokedReason } },
      { runValidators: true }
    );
    const revoked =
      result.modifiedCount === 0
        ? []
        : await this.model
            .find({ ...scope, status: ApiKeyStatus.DISABLED, revokedAt })
            .select('_id')
            .lean<{ _id: unknown }[]>();
    await this.model.updateMany(
      { ...scope, status: ApiKeyStatus.DISABLED, revokedBatchId: { $exists: true } },
      { $unset: { revokedBatchId: 1 } },
      { runValidators: true }
    );
    return { revokedCount: result.modifiedCount, keyIds: revoked.map(key => String(key._id)) };
  }

  /**
   * Undo of `revokeLiveByUserId`: restores each key's prior status, but only for keys of this user still
   * DISABLED by that same batch, so a key revoked again since (by anyone) stays revoked.
   */
  async reactivateByIds(
    userId: string,
    keys: { id: string; status: ApiKeyStatus }[],
    batchId: string
  ): Promise<number> {
    let restored = 0;
    for (const status of new Set(keys.map(key => key.status))) {
      const ids = keys.filter(key => key.status === status).map(key => key.id);
      const result = await this.model.updateMany(
        { _id: { $in: ids }, userId, status: ApiKeyStatus.DISABLED, revokedBatchId: batchId },
        { $set: { status }, $unset: { revokedAt: 1, revokedBy: 1, revokedReason: 1, revokedBatchId: 1 } }
      );
      restored += result.modifiedCount;
    }
    return restored;
  }

  findExpiredKeys() {
    return this.model
      .find({
        status: ApiKeyStatus.ACTIVE,
        expiresAt: { $lt: new Date() },
      })
      .exec();
  }

  // Mirror findActiveByKeyPrefix: an expired key cannot authenticate, so it must
  // not consume a per-user slot. `expiresAt: null` also matches rows with no expiry.
  // `$ne` (not `$nin` on a list) so a legacy row with no metadata stays in the standard pool.
  private activeKeyFilter(userId: string, pool: ApiKeyCapPool): mongoose.QueryFilter<IUserApiKeyDocument> {
    return {
      userId,
      status: ApiKeyStatus.ACTIVE,
      $or: [{ expiresAt: { $gt: new Date() } }, { expiresAt: null }],
      'metadata.createdFrom': pool === 'oauth-exchange' ? 'oauth-exchange' : { $ne: 'oauth-exchange' },
      // `$ne` keeps legacy rows with no billingOwnerType (user-billed by default) in the pool.
      ...(pool === 'personal' && { billingOwnerType: { $ne: CreditHolderType.Organization } }),
    };
  }

  async countActiveByUserId(userId: string, pool: ApiKeyCapPool = 'standard'): Promise<number> {
    return this.model.countDocuments(this.activeKeyFilter(userId, pool));
  }

  async createIfUnderCap(
    doc: Parameters<IUserApiKeyRepository['create']>[0],
    cap: number,
    pool: ApiKeyCapPool
  ): Promise<IUserApiKeyDocument | 'at_cap'> {
    const userId = (doc as { userId: string }).userId;
    const created = await this.model.create(doc);
    try {
      const filter = this.activeKeyFilter(userId, pool);
      const count = await this.model.countDocuments(filter);
      // Over cap: this caller yields. Ranking survivors by createdAt is unsafe because
      // inserts on separate pooled connections commit out of order: a later-stamped key can
      // count `cap` and succeed before an earlier-stamped one commits, so the earlier one
      // would rank itself in and land at cap+1. Yielding never exceeds the cap; the cost is
      // that truly simultaneous creates at cap - 1 can all be rejected (caller may retry).
      if (count > cap) {
        // Hard-delete via the raw driver: the soft-delete plugin's deleteOne would
        // only set deletedAt, leaving the row visible with status ACTIVE.
        await this.model.collection.deleteOne({ _id: created._id });
        return 'at_cap';
      }
      return created;
    } catch (err) {
      // Best-effort cleanup: remove the dangling insert before propagating.
      await this.model.collection.deleteOne({ _id: created._id });
      throw err;
    }
  }

  findByProductId(productId: string) {
    return this.model.find({ productId }).sort({ createdAt: -1 }).exec();
  }

  // Keys BILLED to this org, so the same billingOwnerType conjunct
  // findByOrganizationIdsAndId applies: without it a legacy or direct-DB
  // user-billed row carrying an organizationId would be listed to the org's
  // admins on a surface whose write paths then refuse to resolve it.
  findByOrganizationId(organizationId: string) {
    return this.model
      .find({ organizationId, billingOwnerType: CreditHolderType.Organization })
      .sort({ createdAt: -1 })
      .exec();
  }

  // Positive org-admin scope for the write paths: the key with this id, but only
  // if it is org-billed to one of the caller's administered orgs. The org-set and
  // billingOwnerType filters ARE the authorization predicate, so it fails closed
  // by construction - an empty set short-circuits without a query, and a personal
  // (User-billed) or out-of-set key never matches. Hydrated doc, matching
  // findByUserIdAndId so update() behaves identically on either resolution path.
  findByOrganizationIdsAndId(organizationIds: string[], id: string) {
    if (organizationIds.length === 0) return Promise.resolve(null);
    return this.model
      .findOne({ _id: id, organizationId: { $in: organizationIds }, billingOwnerType: CreditHolderType.Organization })
      .exec();
  }

  findByAgentId(agentId: string) {
    return this.model.find({ agentId, status: ApiKeyStatus.ACTIVE }).sort({ createdAt: -1 }).exec();
  }

  async countActiveByProductId(productId: string): Promise<number> {
    return this.model.countDocuments({
      productId,
      status: { $in: [ApiKeyStatus.ACTIVE, ApiKeyStatus.RATE_LIMITED] },
    });
  }

  async setCallbackSigningSecret(id: string, secret: string, createdAt: Date) {
    await this.model.updateOne(
      { _id: id },
      { $set: { callbackSigningSecret: encryptAtRest(secret), callbackSigningSecretCreatedAt: createdAt } }
    );
  }

  async findCallbackSigningSecret(id: string) {
    const key = await this.model
      .findById(id)
      .select('+callbackSigningSecret userId status expiresAt')
      .lean<Pick<IUserApiKeyDocument, 'callbackSigningSecret' | 'userId' | 'status' | 'expiresAt'>>()
      .exec();
    // decryptAtRest returns '' for ciphertext it cannot decrypt; treat that as "no secret" so a
    // broken key rotation fails the delivery rather than signing with an empty key.
    const secret = key?.callbackSigningSecret ? decryptAtRest(key.callbackSigningSecret) : '';
    if (!key || !secret) return null;
    return { secret, userId: key.userId, status: key.status, expiresAt: key.expiresAt };
  }

  async updateBaseline(id: string, baseline: IUserApiKeyDocument['metadata']['baseline']) {
    await this.model.updateOne(
      { _id: id },
      {
        $set: {
          'metadata.baseline': baseline,
        },
      }
    );
  }
}

const UserApiKeySchema = new mongoose.Schema<IUserApiKeyDocument, IUserApiKeyModel>(
  {
    userId: { type: String, required: true },
    name: { type: String, required: true },
    keyHash: { type: String },
    keyDigest: { type: String },
    keyPrefix: { type: String, required: true, unique: true },
    // Shape only: which values are offered is the app's merged catalog, which a cron or other process
    // without contributions loaded cannot see, and an enum here would fail its re-save of a stored key.
    scopes: [
      {
        type: String,
        required: true,
        validate: { validator: isWellFormedApiKeyScope, message: 'Malformed API key scope: {VALUE}' },
      },
    ],
    status: { type: String, enum: Object.values(ApiKeyStatus), default: ApiKeyStatus.ACTIVE },
    expiresAt: { type: Date },
    lastUsedAt: { type: Date },
    // Revocation audit trail. Every path that flips status to DISABLED must stamp
    // revokedAt, or a revoked key renders with no "when" - see IUserApiKey.
    revokedAt: { type: Date },
    revokedBy: { type: String },
    revokedReason: { type: String },
    // Set only by an admin users-list bulk revoke, so that batch's undo restores its own keys and no others.
    revokedBatchId: { type: String },
    // Encrypted at rest; select: false keeps it out of every read (and out of the whole-doc
    // update() writes rotate/revoke do) except findCallbackSigningSecret. See IUserApiKey.
    callbackSigningSecret: { type: String, select: false },
    callbackSigningSecretCreatedAt: { type: Date },
    rateLimit: {
      requestsPerMinute: { type: Number, required: true, default: 60 },
      requestsPerDay: { type: Number, required: true, default: 1000 },
    },
    usage: {
      totalRequests: { type: Number, default: 0 },
      totalTokens: { type: Number, default: 0 },
      lastRequest: { type: Date },
      requestsToday: { type: Number, default: 0 },
      requestsThisMinute: { type: Number, default: 0 },
      // Cumulative settled spend in credits; written only by incrementSpend ($inc).
      totalSpendCredits: { type: Number, default: 0 },
      // This UTC month's settled spend; written only by incrementSpend.
      monthSpend: {
        period: { type: String },
        credits: { type: Number },
      },
    },
    // Overwatch ingest: product this key is bound to (required when scopes includes OVERWATCH_INGEST_WRITE)
    productId: { type: String },
    productName: { type: String },
    // Billing target. Default User = personal key billed to `userId`. Organization
    // routes this key's AI usage to `organizationId`'s credit pool. See IUserApiKey.
    // Invariant (Organization iff organizationId is set) is enforced only at the
    // sole writer, userApiKeyService/createUserApiKey - not here as a schema
    // validator/hook, because existing tests deliberately construct the
    // mismatched shape via this model directly to exercise the org query filters
    // (see UserApiKeyModel.embed.test.ts); a hook would break that fixture.
    // Bypassing the writer (a script or a direct DB write) can still produce the
    // mismatched shape.
    billingOwnerType: {
      type: String,
      enum: [CreditHolderType.User, CreditHolderType.Organization],
      default: CreditHolderType.User,
    },
    organizationId: { type: String },
    // MCP key (see IUserApiKey.explicitScopeOnly): a security property read on every request, so top-level.
    explicitScopeOnly: { type: Boolean },
    exposureCeiling: { type: String, enum: API_KEY_EXPOSURE_CEILINGS },
    expiryReminderSentAt: { type: Date },
    // Embed key (epic #41): agent this key is bound to (required when scopes includes EMBED_CHAT),
    // its https origin allow-list, and optional white-label branding. See IUserApiKey / IEmbedBranding.
    // `default: undefined` on both so a non-embed key does not materialize an empty
    // `[]`/`{}` (which would otherwise echo in the API response for every key).
    agentId: { type: String },
    allowedOrigins: { type: [String], default: undefined },
    identifiedClientIds: { type: [String], default: undefined },
    identifiedOnly: { type: Boolean },
    dataSources: { type: [String], default: undefined },
    // Lake ids this key is bound to for the manage-but-not-member session admission (see
    // pages/api/v1/sessions/index.ts's preauthorizedLakeIds containment check). Admin-minted only.
    // No index: the only read is by the key's own id (already indexed), never a bulk lookup by
    // lake. `default: undefined` so an ordinary key does not materialize an empty array.
    preauthorizedLakeIds: { type: [String], default: undefined },
    // Org-owned key (see IUserApiKey.orgOwned). `createdByUserId` is set on insert only; `grants`
    // is the key's reach, edited by pages/api/organizations/[id]/api-keys/[keyId]/index.ts.
    orgOwned: {
      type: new mongoose.Schema<{ createdByUserId: string; grants?: OrgApiKeyGrant[] }>(
        {
          createdByUserId: { type: String, required: true },
          grants: {
            type: [
              new mongoose.Schema<OrgApiKeyGrant>(
                {
                  resourceType: { type: String, enum: ['organization', 'group'], required: true },
                  resourceId: { type: String, required: true },
                  permission: { type: String, enum: ['read'], required: true },
                },
                { _id: false }
              ),
            ],
            default: undefined,
          },
        },
        { _id: false }
      ),
      default: undefined,
    },
    branding: {
      type: new mongoose.Schema<IEmbedBranding>(
        {
          primaryColor: { type: String },
          logoUrl: { type: String },
          displayName: { type: String },
          hideBranding: { type: Boolean },
        },
        { _id: false }
      ),
      default: undefined,
    },
    // Lifetime spend ceiling for an embed key, in whole credits. `default: undefined`
    // is load-bearing: absent means "no cap", while a stored 0 is a real cap that
    // blocks all spend - enforcement must guard with `spendCap !== undefined`,
    // never a truthy check.
    spendCap: { type: Number, default: undefined },
    // Owner-set monthly ceiling for an MCP key; absent = uncapped (see IUserApiKey.monthlySpendCap).
    monthlySpendCap: { type: Number, default: undefined },
    // Admin-set prompt moderation exception; see IUserApiKey. select: false keeps the reason and
    // the acting admin out of every key payload, the owner's own listing included.
    moderationException: {
      type: new mongoose.Schema(
        {
          categories: {
            type: [{ type: String, enum: [...MODERATION_EXCEPTION_CATEGORIES] }],
            required: true,
            validate: {
              validator: (categories: string[]) => categories.length > 0,
              message: 'A moderation exception needs at least one category',
            },
          },
          reason: { type: String, required: true },
          setBy: { type: String, required: true },
          setAt: { type: Date, required: true },
        },
        { _id: false }
      ),
      default: undefined,
      select: false,
    },
    metadata: {
      clientIP: { type: String },
      userAgent: { type: String },
      createdFrom: {
        type: String,
        enum: ['dashboard', 'cli', 'api', 'bridge', 'overwatch-admin', 'oauth-exchange'],
        required: true,
      },
      // Set on insert only; service layer must reject updates that change this field. Mongoose does not enforce immutability.
      createdByUserId: { type: String },
      // OAuth client that minted this key via the federated AI-token exchange. See IUserApiKeyMetadata.
      oauthClientId: { type: String },
      payerStanding: { type: String, enum: [...PAYER_STANDINGS] },
      baseline: {
        avgRequestsPerHour: { type: Number },
        avgRequestsPerDay: { type: Number },
        commonIPs: [{ type: String }],
        commonEndpoints: [{ type: String }],
        avgResponseTime: { type: Number },
        peakHours: [{ type: Number }],
        lastCalculatedAt: { type: Date },
      },
    },
  },
  {
    timestamps: true,
    toJSON: {
      virtuals: true,
      transform: function (doc, ret: any) {
        // Never expose the keyHash or keyDigest in JSON responses
        delete ret.keyHash;
        delete ret.keyDigest;
        delete ret.callbackSigningSecret;
        delete ret.moderationException;
        delete ret.expiryReminderSentAt;
        return ret;
      },
    },
    toObject: {
      virtuals: true,
    },
  }
);

UserApiKeySchema.index({ userId: 1, status: 1 });
UserApiKeySchema.index({ keyPrefix: 1, status: 1 });
UserApiKeySchema.index({ expiresAt: 1 });
UserApiKeySchema.index({ createdAt: 1 });
UserApiKeySchema.index({ productId: 1, status: 1 }, { sparse: true });
UserApiKeySchema.index({ organizationId: 1, status: 1 }, { sparse: true });
UserApiKeySchema.index({ agentId: 1, status: 1 }, { sparse: true });
// Partial, not sparse: a sparse compound index would also cover every non-MCP key with an expiresAt.
UserApiKeySchema.index(
  { explicitScopeOnly: 1, expiresAt: 1 },
  { partialFilterExpression: { explicitScopeOnly: true } }
);

UserApiKeySchema.plugin(softDeletePlugin);

export const UserApiKey =
  (mongoose.models.UserApiKey as IUserApiKeyModel) ??
  mongoose.model<IUserApiKeyDocument, IUserApiKeyModel>('UserApiKey', UserApiKeySchema);

export const userApiKeyRepository = new UserApiKeyRepository(UserApiKey);
