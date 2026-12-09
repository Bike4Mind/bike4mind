import { getEffectiveLLMApiKeys } from '@bike4mind/auth/apiKeyService';
import { adminSettingsRepository, apiKeyRepository, mongoose, whenCatalogSeeded } from '@bike4mind/database';
import { newAccountSpendCapAdapters } from '@bike4mind/database/models/billing/newAccountSpendCapAdapters';
import { type ApiKeyTable, getAvailableModels } from '@bike4mind/llm-adapters';
import { resolveToolAvailability } from '@bike4mind/services/llm';
import { getSharedTokenizer } from '@bike4mind/server-utils/utils/chatCompletionDefaults';
import { getSettingsByNames } from '@bike4mind/utils/settings';
import type { WarmupStep } from './bootWarmup';

const DAY_MS = 24 * 60 * 60 * 1000;

const keyLookupDb = { apiKeys: apiKeyRepository, adminSettings: adminSettingsRepository };

/**
 * First-use work the first turn on a fresh task otherwise pays for: filling the settings cache and
 * the model and price list, running the tool key lookups and spend-cap reads once (they cache
 * nothing; this loads their models and opens pool connections), and building the token encoder.
 * Every step only reads and none names a real account, so nothing is billed, written or sent.
 */
export const chatCompletionWarmupSteps = (): WarmupStep[] => [
  {
    name: 'settings-and-models',
    run: async () => {
      // A list built before the catalog seed settles would stay cached without the rows it adds.
      await whenCatalogSeeded();
      // No user, and the raw table as the pipeline passes it: the list is cached per table shape,
      // and this is the one accounts without own keys share.
      const keys = await getEffectiveLLMApiKeys(null, { db: keyLookupDb, getSettingsByNames });
      await getAvailableModels(keys as ApiKeyTable);
    },
  },
  {
    name: 'tool-availability',
    run: () => resolveToolAvailability(undefined, { db: keyLookupDb }, { onLookupError: 'unavailable' }),
  },
  {
    name: 'spend-reads',
    // An id no account has: the queries run and match nothing.
    run: () =>
      newAccountSpendCapAdapters.personalSpendSince(
        new mongoose.Types.ObjectId().toString(),
        new Date(Date.now() - DAY_MS)
      ),
  },
  {
    name: 'token-encoder',
    run: () => getSharedTokenizer().countTokens('warm-up'),
  },
];
