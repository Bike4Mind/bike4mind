import '../../registerMongoosePlugins';
import {
  API_KEY_EXPOSURE_CEILINGS,
  type ApiKeyExposureCeiling,
  IMongoDocument,
  IBaseRepository,
  type IOAuthGrantSpendRepository,
  type MonthlySpendMeter,
  type OAuthGrantSpendState,
} from '@bike4mind/common';
import mongoose, { Schema, model, Model, type QueryFilter } from 'mongoose';
import BaseRepository from '@bike4mind/db-core';

/**
 * A remembered user consent for an OAuth client: the (user, client) pair plus the set of scopes
 * the user has approved. One row per pair (unique index below); an active consent widens `scopes`,
 * and consenting after revocation starts a fresh scope set. The authorize flow upserts it before
 * minting a code, and the token endpoint requires it before issuing a relying-party access token.
 *
 * Deliberately shared across client-authorization surfaces: the federated ai-token exchange is
 * meant to read the same (user, client) grant. Keep this the single source of truth rather than
 * adding a parallel record.
 */
export interface IOAuthGrantDocument extends IMongoDocument {
  userId: string;
  clientId: string;
  scopes: string[];
  /** Where the grant was recorded, e.g. 'authorize' (interactive consent). Audit only. */
  source: string;
  /** Set when the user (or an admin) revokes; a revoked grant no longer satisfies findGrant. */
  revokedAt?: Date | null;
  /** Owner-set monthly ceiling, in credits, on what the client may spend through this grant. Absent = uncapped. */
  monthlySpendCap?: number;
  /** This UTC month's credits settled through the grant: an MCP connector's own calls, or the client's exchange keys. */
  monthSpend?: MonthlySpendMeter;
  /** Highest publish visibility the user allowed at consent (MCP connectors). Absent = private. */
  exposureCeiling?: ApiKeyExposureCeiling;
  /** The client name the user approved, kept for clients with no registration row (metadata documents). */
  clientName?: string;
  /** The connector registered with a redirect URI off the allowlist: held to non-spending scopes and private. */
  clientUnverified?: boolean;
  /** Last request made through this grant, at LAST_USED_RESOLUTION_MS precision. Absent = never used. */
  lastUsedAt?: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface IOAuthGrantRepository extends IBaseRepository<IOAuthGrantDocument>, IOAuthGrantSpendRepository {
  /** The active (non-revoked) grant for this pair, or null. */
  findGrant(userId: string, clientId: string): Promise<IOAuthGrantDocument | null>;
  /** All active (non-revoked) grants for this user, most-recently approved first. */
  listActiveByUser(userId: string): Promise<IOAuthGrantDocument[]>;
  /**
   * Create or widen an active grant; replace revoked scopes with the newly approved scopes. A given
   * exposureCeiling, clientName or monthlySpendCap replaces the stored one: a re-consent can narrow the ceiling.
   */
  upsertGrant(params: UpsertGrantParams): Promise<IOAuthGrantDocument | null>;
  /** Record a request through the grant; a no-op when it was already recorded within LAST_USED_RESOLUTION_MS. */
  touchLastUsed(grantId: string, now?: Date): Promise<void>;
  /** Mark the grant revoked; the next authorization re-prompts. */
  revoke(userId: string, clientId: string): Promise<IOAuthGrantDocument | null>;
}

type UpsertGrantParams = {
  userId: string;
  clientId: string;
  scopes: string[];
  source: string;
  exposureCeiling?: ApiKeyExposureCeiling;
  clientName?: string;
  clientUnverified?: boolean;
  /** A cap the user set at consent; replaces the stored one. Absent leaves the stored cap as it is. */
  monthlySpendCap?: number;
};

type IOAuthGrantModel = Model<IOAuthGrantDocument>;
const MAX_GRANT_UPSERT_ATTEMPTS = 3;
/** lastUsedAt is written at most this often per grant (ms), so a busy client costs no write per request. */
export const LAST_USED_RESOLUTION_MS = 5 * 60 * 1000;

const OAuthGrantSchema = new Schema<IOAuthGrantDocument>(
  {
    userId: { type: String, required: true },
    clientId: { type: String, required: true },
    scopes: { type: [String], default: [] },
    source: { type: String, default: 'authorize' },
    revokedAt: { type: Date, default: null },
    monthlySpendCap: { type: Number, default: undefined },
    monthSpend: {
      period: { type: String },
      credits: { type: Number },
    },
    exposureCeiling: { type: String, enum: API_KEY_EXPOSURE_CEILINGS },
    clientName: { type: String },
    clientUnverified: { type: Boolean },
    lastUsedAt: { type: Date, default: null },
  },
  { timestamps: true }
);

// One grant per (client, user); the upsert keys on it.
OAuthGrantSchema.index({ clientId: 1, userId: 1 }, { unique: true });
// Covers listActiveByUser: equality on userId + revokedAt, sort on updatedAt (most-recently
// re-approved first -- approvedAt in the API response comes from updatedAt).
OAuthGrantSchema.index({ userId: 1, revokedAt: 1, updatedAt: -1 });

class OAuthGrantRepository extends BaseRepository<IOAuthGrantDocument> implements IOAuthGrantRepository {
  constructor(m: IOAuthGrantModel) {
    super(m);
  }

  findGrant(userId: string, clientId: string) {
    return this.model.findOne({ userId, clientId, revokedAt: null }).exec();
  }

  listActiveByUser(userId: string) {
    return this.model.find({ userId, revokedAt: null }).sort({ updatedAt: -1 }).exec();
  }

  async upsertGrant(params: UpsertGrantParams) {
    const filter = { clientId: params.clientId, userId: params.userId };
    const consentDetails = {
      ...(params.exposureCeiling ? { exposureCeiling: params.exposureCeiling } : {}),
      ...(params.clientName ? { clientName: params.clientName } : {}),
      ...(params.clientUnverified !== undefined ? { clientUnverified: params.clientUnverified } : {}),
      ...(params.monthlySpendCap !== undefined ? { monthlySpendCap: params.monthlySpendCap } : {}),
    };
    let attempt = 0;
    while (true) {
      attempt += 1;
      try {
        // Only one concurrent re-consent can reactivate the row. Discard the revoked scopes;
        // later consents widen the now-active row rather than overwriting this approval.
        const reactivated = await this.model
          .findOneAndUpdate(
            { ...filter, revokedAt: { $ne: null } },
            {
              $set: {
                scopes: [...new Set(params.scopes)],
                source: params.source,
                revokedAt: null,
                lastUsedAt: null,
                ...consentDetails,
              },
            },
            { returnDocument: 'after', runValidators: true }
          )
          .exec();
        if (reactivated) return reactivated;

        return await this.model
          .findOneAndUpdate(
            { ...filter, revokedAt: null },
            {
              $addToSet: { scopes: { $each: params.scopes } },
              $set: { source: params.source, revokedAt: null, ...consentDetails },
            },
            { upsert: true, returnDocument: 'after', setDefaultsOnInsert: true, runValidators: true }
          )
          .exec();
      } catch (error: unknown) {
        // An initial insert or a revoke between the guarded writes can race the unique index.
        // Retry both guards, never an unguarded union that could revive revoked permissions.
        const duplicateKey = typeof error === 'object' && error !== null && 'code' in error && error.code === 11000;
        if (!duplicateKey || attempt >= MAX_GRANT_UPSERT_ATTEMPTS) throw error;
      }
    }
  }

  findSpendState(userId: string, clientId: string): Promise<OAuthGrantSpendState | null> {
    return this.findSpendStateWhere({ userId, clientId, revokedAt: null });
  }

  async findSpendStateById(grantId: string): Promise<OAuthGrantSpendState | null> {
    if (!mongoose.isValidObjectId(grantId)) return null;
    return this.findSpendStateWhere({ _id: grantId, revokedAt: null });
  }

  incrementMonthlySpend(userId: string, clientId: string, credits: number, period: string) {
    return this.incrementMonthlySpendWhere({ userId, clientId, revokedAt: null }, credits, period);
  }

  async incrementMonthlySpendById(grantId: string, credits: number, period: string) {
    if (!mongoose.isValidObjectId(grantId)) return;
    await this.incrementMonthlySpendWhere({ _id: grantId, revokedAt: null }, credits, period);
  }

  private async findSpendStateWhere(filter: QueryFilter<IOAuthGrantDocument>) {
    const grant = await this.model
      .findOne(filter)
      .select('monthlySpendCap monthSpend')
      .lean<Pick<IOAuthGrantDocument, 'monthlySpendCap' | 'monthSpend'>>()
      .exec();
    if (!grant) return null;
    return {
      ...(grant.monthlySpendCap !== undefined && grant.monthlySpendCap !== null
        ? { monthlySpendCap: grant.monthlySpendCap }
        : {}),
      ...(grant.monthSpend?.period ? { monthSpend: grant.monthSpend } : {}),
    };
  }

  private async incrementMonthlySpendWhere(active: QueryFilter<IOAuthGrantDocument>, credits: number, period: string) {
    if (!Number.isFinite(credits) || credits <= 0) return;
    // Same two guarded writes as UserApiKeyRepository.incrementSpend. timestamps: false because
    // updatedAt is the grant's approval time (listActiveByUser, the approvedAt field), not a write clock.
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const sameMonth = await this.model.updateOne(
        { ...active, 'monthSpend.period': period },
        { $inc: { 'monthSpend.credits': credits } },
        { timestamps: false, runValidators: true }
      );
      if (sameMonth.matchedCount > 0) return;
      const rolledOver = await this.model.updateOne(
        { ...active, 'monthSpend.period': { $not: { $gte: period } } },
        { $set: { monthSpend: { period, credits } } },
        { timestamps: false, runValidators: true }
      );
      if (rolledOver.matchedCount > 0) return;
    }
  }

  async setMonthlySpendCap(userId: string, clientId: string, monthlySpendCap: number | null) {
    const result = await this.model.updateOne(
      { userId, clientId, revokedAt: null },
      monthlySpendCap === null ? { $unset: { monthlySpendCap: 1 } } : { $set: { monthlySpendCap } },
      { timestamps: false, runValidators: true }
    );
    return result.matchedCount > 0;
  }

  async touchLastUsed(grantId: string, now: Date = new Date()) {
    const stale = new Date(now.getTime() - LAST_USED_RESOLUTION_MS);
    // timestamps: false because updatedAt is the grant's approval time, not a write clock.
    await this.model.updateOne(
      { _id: grantId, revokedAt: null, $or: [{ lastUsedAt: null }, { lastUsedAt: { $lt: stale } }] },
      { $set: { lastUsedAt: now } },
      { timestamps: false, runValidators: true }
    );
  }

  revoke(userId: string, clientId: string) {
    return this.model
      .findOneAndUpdate(
        { userId, clientId, revokedAt: null },
        { $set: { revokedAt: new Date() } },
        { returnDocument: 'after', runValidators: true }
      )
      .exec();
  }
}

export const OAuthGrantModel =
  (mongoose.models['OAuthGrant'] as IOAuthGrantModel) ?? model<IOAuthGrantDocument>('OAuthGrant', OAuthGrantSchema);

export const oauthGrantRepository = new OAuthGrantRepository(OAuthGrantModel);
