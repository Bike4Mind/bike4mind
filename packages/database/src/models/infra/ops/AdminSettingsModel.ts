import '../../../registerMongoosePlugins';
import mongoose, { Model, QueryFilter, Schema } from 'mongoose';
import {
  AdminSettingDoc,
  IAdminSettings,
  IAdminSettingsRepository,
  isEnforceCreditsLocked,
  redactSettingSecrets,
  resolveSettingDefinition,
  SettingKey,
  SettingValue,
  TemporarySettingChange,
} from '@bike4mind/common';
import { decryptAtRest } from '@bike4mind/utils/security';
import { softDeletePlugin } from '../../../utils/mongo';
import { assertUniqueIndexes } from '../../../utils/uniqueIndexes';
import BaseRepository from '@bike4mind/db-core';

/**
 * Sensitive setting values are stored encrypted at rest (see apps/client settings/update.ts
 * and the backfill migration). Decrypt on the way out so server consumers - apiKeyService,
 * getSettingsMap, the Slack/integration readers - transparently receive plaintext. Gated so
 * only an isSensitive key whose value is a string is touched (sreAgentConfig, an object,
 * manages its own per-repo secrets; not-yet-migrated plaintext passes through unchanged).
 * An unknown name is treated as sensitive so a process that never registered contributed
 * settings does not hand back ciphertext. Mutates the passed plain object in place and returns it.
 */
function decryptSettingInPlace<T extends { settingName?: string; settingValue?: unknown }>(setting: T): T;
function decryptSettingInPlace<T extends { settingName?: string; settingValue?: unknown }>(setting: T | null): T | null;
function decryptSettingInPlace(setting: { settingName?: string; settingValue?: unknown } | null) {
  if (!setting || typeof setting.settingValue !== 'string') return setting;
  if (typeof setting.settingName !== 'string') return setting;
  const definition = resolveSettingDefinition(setting.settingName);
  if (!definition || definition.isSensitive) {
    setting.settingValue = decryptAtRest(setting.settingValue);
  }
  return setting;
}

function isDuplicateKey(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { code?: unknown }).code === 11000;
}

// No index on endsAt: the collection holds one row per setting, so the sweep's scan stays small.
const TemporaryChangeSchema = new Schema<TemporarySettingChange>(
  {
    value: { type: Schema.Types.Mixed, required: true },
    previousValue: { type: Schema.Types.Mixed, default: null },
    hadRow: { type: Boolean, required: true },
    endsAt: { type: Date, required: true },
    setBy: {
      userId: { type: String, required: true },
      name: { type: String, required: true },
    },
  },
  { _id: false }
);

interface IAdminSettingsMethods {}

interface IAdminSettingsModel extends Model<IAdminSettings, {}, IAdminSettingsMethods> {}

const AdminSettingsSchema = new Schema<IAdminSettings, IAdminSettingsModel, IAdminSettingsMethods>(
  {
    settingValue: { type: Schema.Types.Mixed, required: true },
    settingName: { type: String, required: true, unique: true },
    temporaryChange: { type: TemporaryChangeSchema, default: undefined },
  },
  {
    timestamps: true,
    virtuals: true,
    toJSON: {
      virtuals: true,
      // Chokepoint: any code path that serialises a hydrated AdminSettings document
      // (e.g. res.json, JSON.stringify) gets a masked settingValue automatically.
      // Trusted reads that need plaintext must use .lean() + decryptSettingInPlace,
      // which bypasses this transform entirely. Does NOT decrypt -- decryption stays
      // in the repository layer where the key is available.
      // Note: redactSettingSecrets is fail-closed -- setting names with no core or contributed
      // definition (e.g. llmModelConfigurations) are also masked. Routes returning a hydrated doc for
      // non-sensitive unmapped settings should avoid res.json(hydratedDoc) and return a
      // plain value or { success: true } instead.
      transform: (_doc, ret) => redactSettingSecrets(ret as AdminSettingDoc),
    },
    toObject: {
      virtuals: true,
      transform: (_doc, ret) => redactSettingSecrets(ret as AdminSettingDoc),
    },
  }
);

AdminSettingsSchema.plugin(softDeletePlugin);

export const AdminSettings =
  (mongoose.models.AdminSettings as IAdminSettingsModel) ??
  mongoose.model<IAdminSettings, IAdminSettingsModel>('AdminSettings', AdminSettingsSchema);

// Only the readers overridden below return plaintext. Inherited find/findById/create/update/updateGuarded serialise through the masking transform
// (sensitive, unmapped and sreAgentConfig secret values), so never write their result back.
class AdminSettingsRepository extends BaseRepository<IAdminSettings> implements IAdminSettingsRepository {
  constructor(model: IAdminSettingsModel) {
    super(model);
  }

  async findBySettingName(settingName: IAdminSettings['settingName']) {
    // lean({ virtuals: true }) keeps the id virtual the prior hydrated toJSON produced
    // (mongoose-lean-virtuals only fires with the flag - see packages/database/src/registerMongoosePlugins.ts).
    const setting = await this.model.findOne({ settingName }).lean({ virtuals: true });
    return decryptSettingInPlace(setting as (IAdminSettings & { settingName: string }) | null);
  }

  async findBySettingNames(settingNames: IAdminSettings['settingName'][]) {
    // lean({ virtuals: true }) bypasses the toJSON masking transform so these trusted
    // callers receive plaintext after decryptSettingInPlace, same as findBySettingName.
    const result = await this.model.find({ settingName: { $in: settingNames } }).lean({ virtuals: true });
    return result.map(r => decryptSettingInPlace(r as IAdminSettings & { settingName: string }));
  }

  async findAllByTag(tag: string) {
    const result = await this.model.find({ tags: { $in: [tag] } }).lean({ virtuals: true });
    return result.map(r => decryptSettingInPlace(r as IAdminSettings & { settingName: string }));
  }

  async findAll() {
    const result = await this.model.find().lean({ virtuals: true });
    return result.map(r => decryptSettingInPlace(r as IAdminSettings & { settingName: string }));
  }

  // Override BaseRepository.findOne which calls .toJSON() and would trigger the masking
  // transform. Lean path bypasses the transform; decryptSettingInPlace restores plaintext.
  async findOne(filter: Record<string, unknown>) {
    const result = await this.model.findOne(filter).lean({ virtuals: true });
    return decryptSettingInPlace(result as (IAdminSettings & { settingName: string }) | null);
  }

  /**
   * Insert-once marker row keyed by settingName: true only for the caller whose upsert created it.
   * The name is outside settingsMap, so the settings readers mask the row like any unmapped one.
   * With staleAfterMs, a claim older than that is taken over, so a holder that died before
   * releasing it cannot block the slot forever; the conditional update keeps one winner.
   */
  async claimOnce(settingName: string, claimId: string, staleAfterMs?: number): Promise<boolean> {
    await assertUniqueIndexes(this.model, [{ settingName: 1 }]);
    const now = new Date();
    try {
      const res = await this.model.updateOne(
        { settingName } as QueryFilter<IAdminSettings>,
        { $setOnInsert: { settingValue: { claimId, claimedAt: now } } },
        { upsert: true }
      );
      if (res.upsertedCount === 1) return true;
    } catch (err) {
      if (!isDuplicateKey(err)) throw err;
    }
    if (staleAfterMs === undefined) return false;
    const takeover = await this.model.updateOne(
      {
        settingName,
        'settingValue.claimedAt': { $lt: new Date(now.getTime() - staleAfterMs) },
      } as QueryFilter<IAdminSettings>,
      { $set: { settingValue: { claimId, claimedAt: now } } }
    );
    return takeover.modifiedCount === 1;
  }

  // Keyed by claimId so a caller can only release the claim it took.
  async releaseClaim(settingName: string, claimId: string): Promise<boolean> {
    const res = await this.model.deleteOne(
      { settingName, 'settingValue.claimId': claimId } as QueryFilter<IAdminSettings>,
      { hardDelete: true }
    );
    return (res?.deletedCount ?? 0) > 0;
  }

  async getSettingsValue<K extends SettingKey>(settingName: K): Promise<SettingValue<K> | undefined> {
    return (await this.getSettingsValueWithSource(settingName)).value;
  }

  /** The effective value plus where it came from: a platform lock, a valid stored row, or the default. */
  async getSettingsValueWithSource<K extends SettingKey>(
    settingName: K
  ): Promise<{ value: SettingValue<K> | undefined; source: 'locked' | 'stored' | 'default' }> {
    if (settingName === 'enforceCredits' && isEnforceCreditsLocked()) {
      return { value: true as SettingValue<K>, source: 'locked' };
    }
    const setting = await this.findOne({ settingName }); // findOne already decrypts via lean path
    const definition = resolveSettingDefinition(settingName);
    if (!definition) return { value: undefined, source: 'default' };
    const value = definition.schema.safeParse(setting?.settingValue);

    if (!value.success) return { value: definition.defaultValue as SettingValue<K> | undefined, source: 'default' };
    return { value: value.data as SettingValue<K>, source: setting ? 'stored' : 'default' };
  }
}

export const adminSettingsRepository = new AdminSettingsRepository(AdminSettings);
