import { refuseExchangeKey } from '@server/auth/refuseExchangeKey';
import { AdminSettings } from '@bike4mind/database/models/infra/ops/AdminSettingsModel';
import {
  ApiKeyScope,
  allSettingDefinitions,
  hasAdminPermission,
  isEnforceCreditsLocked,
  settingsMap,
  TEMPORARY_SETTING_FIELD,
  userReadableSettingKeys,
  type AdminSettingDoc,
} from '@bike4mind/common';
import { redactStoredSetting } from '@server/utils/redactStoredSetting';
import { baseApi } from '@server/middlewares/baseApi';
import { ensurePublicSettingsArtifactOncePerInstance } from '@bike4mind/server-utils/utils/publicSettingsArtifact';

const handler = baseApi({
  requiredScopes: [ApiKeyScope.ME_READ, ApiKeyScope.ADMIN],
  grandfatherLegacyKeys: true,
}).get(async (req, res) => {
  if (refuseExchangeKey(req, res)) return;
  // Bootstrap/self-heal the public CDN config artifact once per Lambda instance (M2.5).
  // Kick it off here and await before responding (below) - overlapping it with the settings
  // query. It MUST be awaited: in Lambda, un-awaited work is dropped when the handler
  // responds, so fire-and-forget never actually writes the artifact (verified on preview).
  // Only the first call per cold instance does work; later calls resolve instantly.
  const bootstrap = ensurePublicSettingsArtifactOncePerInstance(req.logger);

  // Opt-IN for non-admins. The previous filter was opt-OUT on `isSensitive`, so every
  // setting nobody remembered to tag reached any authenticated caller (or API key) --
  // sreAgentConfig, contextTelemetryAlerts and prReportIdentityMap among them: operational
  // config and a staff-to-Slack identity map, none of it `isSensitive`, none of it the
  // caller's business. See userReadableSettingKeys().
  const canReadFullCatalog =
    hasAdminPermission(req.user, 'settings:manage') &&
    (!req.apiKeyInfo || req.apiKeyInfo.scopes.includes(ApiKeyScope.ADMIN));
  const permittedKeys = canReadFullCatalog ? allSettingDefinitions().map(s => s.key) : userReadableSettingKeys();

  // Only fetch the specific settings that users are allowed to see. Contributed settings have keys outside
  // the SettingKey registry, so IAdminSettings cannot type this filter.
  const permittedFilter: Record<string, unknown> = { settingName: { $in: permittedKeys } };
  const settings = await AdminSettings.find(permittedFilter).lean();

  // WHO may fetch a setting is decided above; this is the separate question of what the
  // value looks like on the way out. Redact regardless, so a sensitive value never reaches
  // the browser THROUGH THIS ENDPOINT - admins get a mask and write a replacement, never a
  // round-trip of the stored secret. Still needed after the opt-in change: admins read the
  // full catalog, and a `userReadable` setting can carry a secret SUBFIELD.
  //
  // Scope, deliberately stated: this closes the HTTP read path only. It is NOT a
  // system-wide guarantee. The `adminsettings` WebSocket subscription
  // (UserSettingsContext) still fans unredacted documents out to admin browsers and
  // lands them in the same react-query cache key this endpoint fills, and
  // GET /api/settings returns the collection unredacted. Both are pre-existing and
  // tracked separately. The real chokepoint for all three would be a redacting
  // toJSON/toObject transform on AdminSettingsSchema.
  //
  // Server-side consumers (apiKeyService.getEffective*) read AdminSettings directly and
  // are unaffected by this endpoint.
  //
  // Sensitive values are stored encrypted; redactStoredSetting decrypts only those, so the mask
  // carries the real last-4 rather than the ciphertext tail and only the mask leaves the server.
  const redacted: AdminSettingDoc[] = (settings ?? []).map(redactStoredSetting);

  // Who set a temporary value, and what it goes back to, is for admins who can manage settings.
  if (!canReadFullCatalog) {
    for (const row of redacted) delete row[TEMPORARY_SETTING_FIELD];
  }

  // Hosted always meters credits, even if a stored row says false.
  if (isEnforceCreditsLocked()) {
    for (const row of redacted) {
      if (row.settingName === 'enforceCredits') row.settingValue = true;
    }
  }

  // defaultEmbeddingModel's default is env-dependent on self-host (a local Ollama embedder when
  // no cloud key, else the cloud default - see defaultEmbeddingModelForEnv). The client cannot
  // re-derive it: OLLAMA_BASE_URL is not inlined into the browser bundle, so a browser fallback
  // resolves to the cloud default and then flags every locally-embedded file as a model mismatch
  // (useEmbeddingMismatchStatus). When no admin override is stored, surface the server-resolved
  // effective default so client and server agree. Hosted is unaffected (same cloud default).
  if (
    !redacted.some(s => s.settingName === 'defaultEmbeddingModel') &&
    permittedKeys.includes('defaultEmbeddingModel')
  ) {
    redacted.push({
      settingName: 'defaultEmbeddingModel',
      settingValue: settingsMap.defaultEmbeddingModel.defaultValue,
    });
  }

  // Ensure the bootstrap completes before the handler returns (Lambda freeze - see above).
  // Swallowed internally, so this never fails the read.
  await bootstrap;

  return res.json(redacted);
});

export const config = {
  api: {
    externalResolver: true,
  },
};

export default handler;
