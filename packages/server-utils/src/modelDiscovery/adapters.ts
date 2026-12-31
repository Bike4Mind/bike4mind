import {
  MODEL_ID_ALIASES,
  adminSettingsRepository,
  apiKeyRepository,
  cacheRepository,
  modelCatalogRepository,
  modelDiscoveryRunRepository,
  modelDiscoveryStateRepository,
  modelPriceRepository,
} from '@bike4mind/database';
import { ModelBackend } from '@bike4mind/common';
import { getSettingsByNames } from '@bike4mind/utils';
import { adapterModelIds, resolveCatalogRecords, resolveDispatchForRecord } from '@bike4mind/llm-adapters';
import { modelDiscoveryService } from '@bike4mind/services';
import type { Logger } from '@bike4mind/observability';
import { Resource } from 'sst';
import { createBedrockControlPlane } from './bedrockControlPlane';
import { bumpModelListRevision } from './modelListRevision';

type ModelDiscoveryAdapters = modelDiscoveryService.ModelDiscoveryAdapters;
type DiscoveryEnv = modelDiscoveryService.DiscoveryEnv;
type JoinTarget = modelDiscoveryService.JoinTarget;

/** One catalog read per run, shared by the Bedrock and aggregator sources. */
interface CatalogView {
  /** Every id the catalog holds - the universe an aggregator may patch (sec 5.5). */
  targets: JoinTarget[];
  /**
   * Ids already 'active' and not auto-disabled, so Bedrock skips their per-model availability call.
   * An auto-disabled one is asked again: that answer is the only thing that can lift the disable.
   */
  activeModelIds: Set<string>;
  /**
   * This view is not a picture of the catalog: the read threw, or it returned
   * nothing. An empty view always means "unknown", never "the catalog is empty",
   * and a zero-row read is exactly what an install whose seeding failed has
   * (priceCatalogBootstrap catches that and boots anyway).
   */
  degraded?: true;
}

const EMPTY_VIEW: CatalogView = { targets: [], activeModelIds: new Set(), degraded: true };

interface CatalogViewReader {
  read: () => Promise<CatalogView>;
  /** Drops the memo, so the next read sees the rows this run has already appended. */
  refresh: () => void;
}

/**
 * The catalog as the join and the Bedrock fan-out need to see it.
 *
 * Read through `resolveCatalogRecords` rather than off the raw rows so this
 * sees the same per-field-group precedence the runtime read path applies: an
 * operator row that retires a model must not leave it in the "active, skip the
 * availability check" set because a discovery row underneath still says active.
 *
 * A read that fails OR comes back empty degrades to an empty view, which costs
 * coverage (every id unmatched, every Bedrock model probed) rather than
 * correctness. For the OpenAI new-model docs leg an empty view is NOT safe - it
 * would make every listed id look new - so that one reads `degraded` and stays off.
 */
function readCatalogView(logger: Logger): CatalogViewReader {
  // Memoized per convergence pass: three sources ask for this and none of them
  // should trigger its own aggregation, but a pass that re-joined against the
  // run-start snapshot could only repeat the pass before it. The runner calls
  // refresh() between passes; nothing refreshes it between runs.
  let pending: Promise<CatalogView> | null = null;

  const load = async (): Promise<CatalogView> => {
    try {
      const resolved = resolveCatalogRecords(await modelCatalogRepository.rowsInForce());
      const targets: JoinTarget[] = [];
      const activeModelIds = new Set<string>();
      for (const { modelId, record } of resolved.values()) {
        const backend = record.backend;
        targets.push({ modelId, backend: typeof backend === 'string' ? backend : undefined });
        const lifecycle = record.lifecycle as { status?: string } | undefined;
        if (lifecycle?.status === 'active' && record.autoDisabled !== true) activeModelIds.add(modelId);
      }
      // A clean read of zero rows is indistinguishable from a failed one for
      // every consumer here, and it is reachable: boot continues after a seeding
      // failure. Reporting it as a healthy empty catalog would hand the docs leg
      // an empty Set and make every listed OpenAI id look new.
      return targets.length === 0 ? EMPTY_VIEW : { targets, activeModelIds };
    } catch (error) {
      logger.warn(
        `[model-discovery] catalog read failed; joining against nothing this run: ${
          error instanceof Error ? error.message : String(error)
        }`
      );
      return EMPTY_VIEW;
    }
  };

  return {
    read: () => (pending ??= load()),
    refresh: () => {
      pending = null;
    },
  };
}

/**
 * Every source, unconditionally. `isConfigured` is what gates a source per run
 * (no key, no egress, IAM-less self-host), so the registry itself is static
 * data and a source is never silently absent because of how a driver was wired.
 */
function buildSources(catalogView: CatalogViewReader): ModelDiscoveryAdapters['sources'] {
  const targets = async () => (await catalogView.read()).targets;

  return [
    modelDiscoveryService.createOpenAiSource({
      knownModelIds: async () => {
        const view = await catalogView.read();
        if (view.degraded) return undefined;
        return new Set([...view.targets.map(target => target.modelId), ...(await adapterModelIds())]);
      },
    }),
    modelDiscoveryService.createAnthropicSource(),
    modelDiscoveryService.createXaiSource(),
    modelDiscoveryService.createKimiSource(),
    modelDiscoveryService.createDeepSeekSource(),
    modelDiscoveryService.createSubqSource(),
    modelDiscoveryService.createGeminiSource(),
    modelDiscoveryService.createOllamaSource(),
    modelDiscoveryService.createBflSource(),
    modelDiscoveryService.createElevenLabsSource(),
    modelDiscoveryService.createBedrockSource({
      // A thunk: the SDK client is built when the source runs, so a deployment
      // whose credentials never reach Bedrock pays nothing for the wiring.
      client: () => createBedrockControlPlane(),
      activeModelIds: async () => (await catalogView.read()).activeModelIds,
      catalogModelIds: async () =>
        (await targets()).filter(target => target.backend === ModelBackend.Bedrock).map(target => target.modelId),
    }),
    modelDiscoveryService.createModelsDevSource({ targets, aliases: MODEL_ID_ALIASES }),
    modelDiscoveryService.createLiteLlmSource({ targets, aliases: MODEL_ID_ALIASES }),
  ];
}

/**
 * A linked SST secret, read by name. Three of these (XAI_API_KEY,
 * MOONSHOT_API_KEY, DEEPSEEK_API_KEY) postdate the original secret set and the generated sst-env.d.ts only learns about them on the next
 * deploy, so a compile-time `Resource.X` access
 * would break the build on a fresh checkout. Indexing a Record view keeps
 * secrets linked rather than copied into the lambda environment, which is the
 * repo's convention, without depending on the generated declaration. Any
 * unlinked or unregistered name degrades to undefined ("not configured").
 */
function linkedSecret(name: string): string | undefined {
  try {
    return (Resource as unknown as Record<string, { value?: string } | undefined>)[name]?.value;
  } catch {
    return undefined;
  }
}

/**
 * Provider keys for a run. SST secrets arrive as linked Resources, not as
 * process.env, so a hosted deployment's keys would be invisible to
 * getDiscoveryCredentials without this bridge. process.env wins where it is
 * set, which is the self-host tier (.env.selfhost) reading exactly as before.
 * OpenAI and Anthropic are deliberately not bridged: hosted resolves them from the
 * admin-setting platform key.
 */
export function discoveryEnv(): DiscoveryEnv {
  return Object.freeze({
    ...process.env,
    GEMINI_API_KEY: process.env.GEMINI_API_KEY ?? linkedSecret('GEMINI_API_KEY'),
    XAI_API_KEY: process.env.XAI_API_KEY ?? linkedSecret('XAI_API_KEY'),
    MOONSHOT_API_KEY: process.env.MOONSHOT_API_KEY ?? linkedSecret('MOONSHOT_API_KEY'),
    DEEPSEEK_API_KEY: process.env.DEEPSEEK_API_KEY ?? linkedSecret('DEEPSEEK_API_KEY'),
    // Unlinked until a deploy adds the secret; linkedSecret then degrades to undefined.
    SUBQ_API_KEY: process.env.SUBQ_API_KEY ?? linkedSecret('SUBQ_API_KEY'),
  });
}

/**
 * The one wiring both drivers use, so "the cron and the worker run the same
 * thing" is true by construction rather than by review. Everything
 * deployment-specific (which repositories, which credentials, which env, which
 * AWS client) is decided here; the service itself takes no globals.
 *
 * Call it once per run: the source registry it builds carries a memoized
 * catalog read, and reusing an adapters object across runs would reuse that
 * snapshot too. Inside a run the runner invalidates it per convergence pass
 * through refreshCatalogView.
 */
export function buildModelDiscoveryAdapters(logger: Logger): ModelDiscoveryAdapters {
  const env = discoveryEnv();
  const catalogView = readCatalogView(logger);
  return {
    db: {
      catalog: modelCatalogRepository,
      discoveryState: modelDiscoveryStateRepository,
      discoveryRuns: modelDiscoveryRunRepository,
      cache: cacheRepository,
      adminSettings: adminSettingsRepository,
      prices: modelPriceRepository,
    },
    sources: buildSources(catalogView),
    refreshCatalogView: catalogView.refresh,
    onModelListChanged: async () => {
      await bumpModelListRevision();
    },
    resolveCredentials: options =>
      modelDiscoveryService.getDiscoveryCredentials(
        { db: { apiKeys: apiKeyRepository, adminSettings: adminSettingsRepository }, getSettingsByNames },
        env,
        options
      ),
    // Seed-side derivation of the dispatch group: without it a newly discovered
    // model has no adapterFamily and stays metadata-only forever.
    resolveDispatch: resolveDispatchForRecord,
    // What turns tools on for a new OpenAI model without a human: the resolver
    // cannot tell which tool transport an id takes, so the probe asks it.
    probeDispatch: modelDiscoveryService.probeOpenAiDispatch,
    logger,
    env,
  };
}
