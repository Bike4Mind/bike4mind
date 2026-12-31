import { getSettingsByNames } from '@bike4mind/utils/settings';
import type { ApiKeyTable, ICompletionBackend } from '@bike4mind/llm-adapters';
import { resolveSuccessorChain } from '@bike4mind/llm-adapters/resolveDeprecatedModel';
import { Logger } from '@bike4mind/observability';
import { ChatModels, ModelBackend, SpeechToTextModels, type ModelInfo } from '@bike4mind/common';
import { apiKeyRepository } from '@bike4mind/database/models/auth/ApiKeyModel';
import { adminSettingsRepository, AdminSettings } from '@bike4mind/database/models/infra/ops/AdminSettingsModel';
import * as apiKeyService from '@bike4mind/auth/apiKeyService';
import {
  OperationsModelConfig,
  OperationsModelResult,
  DEFAULT_OPERATIONS_IMAGE_MODEL,
  getDefaultImageModel,
  getApiKeyTypeFromBackend,
} from '../utils/modelResolvers';

/**
 * System-level key table passed to getAvailableModels/getLlmByModel. Aliases the
 * shared ApiKeyTable rather than redeclaring the provider list: the local shape
 * this replaced had drifted a provider behind, so background auto-naming,
 * summaries and research could never reach a newly added backend.
 */
type OperationsApiKeyTable = ApiKeyTable;

type LlmAdapters = typeof import('@bike4mind/llm-adapters');

// The LLM backends load at the first model resolution, so config-only callers never pay for them.
const loadLlmAdapters = (): Promise<LlmAdapters> => import('@bike4mind/llm-adapters');

/**
 * The operations text model used when the `operationsModel` admin setting is missing or names a
 * model this deployment cannot run. Cheapest current-generation OpenAI text model.
 */
export const DEFAULT_OPERATIONS_TEXT_MODEL = ChatModels.GPT5_6_LUNA;

/** Operations speech-to-text model when none is configured; the catalog has no newer option. */
export const DEFAULT_OPERATIONS_SPEECH_MODEL = SpeechToTextModels.WHISPER_1;

/** Tried in order after the preferred model, before falling back to any available text model. */
const OPERATIONS_TEXT_MODEL_FALLBACKS: readonly string[] = [
  DEFAULT_OPERATIONS_TEXT_MODEL,
  ChatModels.GPT5_4_MINI,
  ChatModels.GPT4o_MINI,
];

/** Text-only operations result: no image/speech resolution. */
export type OperationsTextModelResult = Pick<OperationsModelResult, 'modelId' | 'llm' | 'modelInfo'>;

export type OperationsModelOptions = { endUserId?: string | null };

/**
 * Get effective API key directly from ModelBackend without needing to convert to ApiKeyType first
 * Returns null for backends that don't use API keys (like Bedrock)
 */
export const getEffectiveApiKeyByBackend = async (userId: string, backend: ModelBackend): Promise<string | null> => {
  const apiKeyType = getApiKeyTypeFromBackend(backend);

  if (apiKeyType === null) {
    // Backend doesn't use API keys (e.g., Bedrock uses AWS credentials)
    return null;
  }

  const dbAdapters = { db: { apiKeys: apiKeyRepository, adminSettings: adminSettingsRepository }, getSettingsByNames };
  return (await apiKeyService.getEffectiveApiKey(userId, { type: apiKeyType }, dbAdapters)) || null;
};

/**
 * This deployment has no operations text model it can actually call (no model in the
 * catalog, or no usable backend key). A typed signal rather than a message, so callers
 * that advertise `provider_not_configured` can map it without matching strings.
 */
export class OperationsModelUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OperationsModelUnavailableError';
  }
}

// The row lives outside the SettingKey registry (its value is an object), so IAdminSettings cannot type this filter.
const OPERATIONS_MODEL_FILTER: Record<string, unknown> = { settingName: 'operationsModel' };

export class OperationsModelService {
  private static logger = new Logger({ metadata: { service: 'OperationsModelService' } });

  /**
   * Self-host operations fallback: pick a local Ollama text model.
   *
   * Background tasks (auto-naming, summaries, research) need a text model even
   * when no cloud key is set. The generic "any text model" fallback would pick a
   * Bedrock model first when one is listed (getAvailableModels enumerates Bedrock
   * ahead of Ollama; on self-host only once BEDROCK_AWS_* is set), which would pull
   * background work off the local model the operator set up. Prefer the
   * operator's primary pull (first token of OLLAMA_PULL_MODELS) so the chat model
   * is chosen over the embedder, else the first available Ollama text model.
   *
   * Returns undefined unless B4M_SELF_HOST is set and a local text model exists,
   * so callers fall through to the unchanged cloud chain.
   */
  private static resolveSelfHostDefaultTextModel(models: ModelInfo[]): ModelInfo | undefined {
    if (process.env.B4M_SELF_HOST !== 'true') return undefined;

    const ollamaTextModels = models.filter(m => m.backend === ModelBackend.Ollama && m.type === 'text');
    if (ollamaTextModels.length === 0) return undefined;

    const firstPull = process.env.OLLAMA_PULL_MODELS?.trim().split(/\s+/)[0];
    const chosen = (firstPull && ollamaTextModels.find(m => m.id === firstPull)) || ollamaTextModels[0];

    this.logger.info(`Self-host: defaulting operations text model to ${chosen.id} (${chosen.backend})`);
    return chosen;
  }

  /** True when a cloud text-model API key is available; gates the self-host Ollama default. */
  private static hasCloudTextKey(apiKeyTable: OperationsApiKeyTable): boolean {
    // Kimi, DeepSeek and SubQ count: all are hosted text providers, so holding only
    // one of their keys should stop self-host from defaulting operations to
    // local Ollama.
    return !!(
      apiKeyTable.openai ||
      apiKeyTable.anthropic ||
      apiKeyTable.gemini ||
      apiKeyTable.xai ||
      apiKeyTable.kimi ||
      apiKeyTable.deepseek ||
      apiKeyTable.subq
    );
  }

  /**
   * Shared operations text-model selection chain (no LLM init, no image/speech).
   * Order: self-host local Ollama (only when self-host and no cloud key) ->
   * the preferred model id (admin config or hardcoded default) -> OPERATIONS_TEXT_MODEL_FALLBACKS ->
   * any available text model. Throws only when no text model exists at all.
   */
  private static pickOperationsTextModelInfo(
    apiKeyTable: OperationsApiKeyTable,
    models: ModelInfo[],
    preferredModelId?: string
  ): ModelInfo {
    let modelInfo = OperationsModelService.hasCloudTextKey(apiKeyTable)
      ? undefined
      : OperationsModelService.resolveSelfHostDefaultTextModel(models);

    if (!modelInfo && preferredModelId) {
      modelInfo = models.find(m => m.id === preferredModelId);
    }
    for (const fallbackId of OPERATIONS_TEXT_MODEL_FALLBACKS) {
      if (modelInfo) break;
      modelInfo = models.find(m => m.id === fallbackId);
    }
    if (!modelInfo) {
      modelInfo = OperationsModelService.pickAnyTextModel(models);
    }
    if (!modelInfo) {
      throw new OperationsModelUnavailableError('No text models available for operations');
    }
    return modelInfo;
  }

  /**
   * Last-resort pick: the first text model, walked to its successor when the caller can run it.
   * Bedrock enumerates legacy ids first, and AWS denies a Legacy model outright to an account
   * that has not invoked it in 30 days. resolveSuccessorChain, not resolveDeprecatedModelId:
   * this is our own fallback, not a pinned request, so it must not count toward [model-sunset].
   */
  private static pickAnyTextModel(models: ModelInfo[]): ModelInfo | undefined {
    const first = models.find(m => m.type === 'text');
    if (!first) return undefined;

    const successorId = resolveSuccessorChain(first.id);
    if (successorId === first.id) return first;

    const successor = models.find(m => m.id === successorId);
    if (!successor) {
      this.logger.warn(
        `Operations fallback ${first.id} is superseded and its successor ${successorId} is unavailable; keeping it`
      );
      return first;
    }
    this.logger.info(`Operations fallback ${first.id} is superseded; using its successor ${successorId}`);
    return successor;
  }

  /**
   * Build a usable image backend starting from `candidate`, retrying down
   * getDefaultImageModel's priority order when a candidate's backend fails to
   * construct (e.g. a local-image model whose server is currently
   * unreachable). Returns `{ undefined, null }` once every image model in the
   * catalog has been tried and none could build.
   */
  private static pickWorkingImageModel(
    getLlmByModel: LlmAdapters['getLlmByModel'],
    apiKeyTable: OperationsApiKeyTable,
    models: ModelInfo[],
    candidate: ModelInfo | undefined,
    logLabel: string,
    endUserId?: string | null
  ): { imageModelInfo: ModelInfo | undefined; imageLlm: ICompletionBackend | null } {
    const tried = new Set<string>();
    let next = candidate;

    while (next && !tried.has(next.id)) {
      tried.add(next.id);
      let llm: ICompletionBackend | null = null;
      try {
        llm = getLlmByModel(apiKeyTable, { modelInfo: next, logger: this.logger, endUserId });
      } catch (err) {
        this.logger.warn(`Failed to initialize ${logLabel} image model ${next.id}`, err);
      }
      if (llm) {
        return { imageModelInfo: next, imageLlm: llm };
      }

      this.logger.warn(
        `Failed to initialize ${logLabel} image model ${next.id} - trying the next available image model`
      );
      next = getDefaultImageModel(models, tried);
    }

    this.logger.warn(`No usable image models available for ${logLabel} - continuing without image support`);
    return { imageModelInfo: undefined, imageLlm: null };
  }

  /**
   * Resolve ONLY the operations text model and its LLM - never image or speech.
   *
   * Background tasks (research, summaries) need a text model and must not fail when
   * no image/speech model is configured or available, unlike getOperationsModel which
   * resolves all three. Uses the same text-selection chain (self-host Ollama default
   * -> admin-configured model -> cloud fallbacks).
   * Pass options.endUserId (the requesting user's id) when the call runs on behalf of a user; omit for system jobs.
   */
  static async getOperationsTextModel(options: OperationsModelOptions = {}): Promise<OperationsTextModelResult> {
    const dbAdapters = {
      db: { apiKeys: apiKeyRepository, adminSettings: adminSettingsRepository },
      getSettingsByNames,
    };
    const coreKeys = await apiKeyService.getEffectiveLLMApiKeys('system', dbAdapters);
    const { buildApiKeyTable, getAvailableModels, getLlmByModel } = await loadLlmAdapters();
    const apiKeyTable = buildApiKeyTable(coreKeys);
    const models = await getAvailableModels(apiKeyTable);

    // Prefer the admin-configured operations model; else the hardcoded default id.
    const config = await this.getOperationsModelConfig();
    const modelInfo = OperationsModelService.pickOperationsTextModelInfo(
      apiKeyTable,
      models,
      config?.modelId ?? DEFAULT_OPERATIONS_TEXT_MODEL
    );

    const llm = getLlmByModel(apiKeyTable, { modelInfo, logger: this.logger, endUserId: options.endUserId });
    if (!llm) {
      throw new OperationsModelUnavailableError(`Failed to initialize operations text model ${modelInfo.id}`);
    }

    this.logger.info(`Using operations text model: ${modelInfo.id} (${modelInfo.backend})`);
    return { modelId: modelInfo.id, llm, modelInfo };
  }

  /**
   * Get the configured operations model and initialize LLM
   * Pass options.endUserId (the requesting user's id) when the call runs on behalf of a user; omit for system jobs.
   */
  static async getOperationsModel(options: OperationsModelOptions = {}): Promise<OperationsModelResult> {
    try {
      let setting;
      try {
        setting = await Promise.race([
          AdminSettings.findOne(OPERATIONS_MODEL_FILTER).lean().exec(),
          new Promise((_, reject) => setTimeout(() => reject(new Error('Database timeout')), 5000)),
        ]);
      } catch (dbError) {
        this.logger.warn('Database timeout getting operations model setting, using hardcoded default');
        return await this.getHardcodedDefaultOperationsModel(options);
      }

      if (!setting) {
        this.logger.warn('Operations model not configured, using default');
        return await this.getDefaultOperationsModel(options);
      }

      const config = (setting as any).settingValue as unknown as OperationsModelConfig;

      // Resolve available models using the system-level API keys
      const dbAdapters = {
        db: { apiKeys: apiKeyRepository, adminSettings: adminSettingsRepository },
        getSettingsByNames,
      };
      const coreKeys = await apiKeyService.getEffectiveLLMApiKeys('system', dbAdapters);
      const { buildApiKeyTable, getAvailableModels, getLlmByModel } = await loadLlmAdapters();
      const apiKeyTable = buildApiKeyTable(coreKeys);
      const models = await getAvailableModels(apiKeyTable);

      const modelInfo = models.find(m => m.id === config.modelId);

      if (!modelInfo) {
        this.logger.error(`Operations model ${config.modelId} not available, using default`);
        return await this.getDefaultOperationsModel(options);
      }

      const llm = getLlmByModel(apiKeyTable, {
        modelInfo,
        logger: this.logger,
        endUserId: options.endUserId,
      });

      if (!llm) {
        this.logger.error(`Failed to initialize LLM for operations model ${modelInfo.id}`);
        throw new OperationsModelUnavailableError(`Failed to initialize operations model ${modelInfo.id}`);
      }

      let imageModelInfo = models.find(m => m.id === config.imageModelId);

      if (!imageModelInfo) {
        this.logger.warn(
          `Configured image model ${config.imageModelId} not available (possibly deprecated), falling back to default`
        );
        imageModelInfo = getDefaultImageModel(models);
      }

      // Image model is optional - a deployment with no configured image backend
      // (e.g. self-host with no BFL/OpenAI/local-image key) has none, and
      // text-only operations callers must not fail on that account.
      const imagePick = OperationsModelService.pickWorkingImageModel(
        getLlmByModel,
        apiKeyTable,
        models,
        imageModelInfo,
        'operations',
        options.endUserId
      );
      imageModelInfo = imagePick.imageModelInfo;
      const imageLlm = imagePick.imageLlm;

      // Speech model is optional - proceed without it if unavailable
      const speechModelInfo = models.find(m => m.id === config.speechModelId);
      let speechLlm = null;

      if (!speechModelInfo) {
        this.logger.warn(`Speech model ${config.speechModelId} not available - continuing without speech support`);
      } else {
        speechLlm = getLlmByModel(apiKeyTable, {
          modelInfo: speechModelInfo,
          logger: this.logger,
          endUserId: options.endUserId,
        });

        if (!speechLlm) {
          this.logger.warn(
            `Failed to initialize LLM for operations speech model ${config.speechModelId} - continuing without speech support`
          );
          speechLlm = null;
        }
      }

      return {
        modelId: modelInfo.id,
        llm,
        modelInfo,
        imageLlm,
        imageModelId: imageModelInfo ? imageModelInfo.id : null,
        imageModelInfo: imageModelInfo || null,
        speechLlm,
        speechModelId: speechModelInfo ? speechModelInfo.id : null,
        speechModelInfo: speechModelInfo || null,
      };
    } catch (error) {
      this.logger.error('Error getting operations model:', error);
      // If all else fails, try hardcoded default without database
      return await this.getHardcodedDefaultOperationsModel(options);
    }
  }

  /**
   * Get hardcoded default operations model (no database access)
   */
  private static async getHardcodedDefaultOperationsModel(
    options: OperationsModelOptions
  ): Promise<OperationsModelResult> {
    const defaultConfig: OperationsModelConfig = {
      modelId: DEFAULT_OPERATIONS_TEXT_MODEL,
      imageModelId: DEFAULT_OPERATIONS_IMAGE_MODEL,
      speechModelId: DEFAULT_OPERATIONS_SPEECH_MODEL,
    };

    const dbAdapters = {
      db: { apiKeys: apiKeyRepository, adminSettings: adminSettingsRepository },
      getSettingsByNames,
    };
    const coreKeys = await apiKeyService.getEffectiveLLMApiKeys('system', dbAdapters);
    const { buildApiKeyTable, getAvailableModels, getLlmByModel } = await loadLlmAdapters();
    const apiKeyTable = buildApiKeyTable(coreKeys);
    const models = await getAvailableModels(apiKeyTable);

    const modelInfo = OperationsModelService.pickOperationsTextModelInfo(apiKeyTable, models, defaultConfig.modelId);

    const llm = getLlmByModel(apiKeyTable, {
      modelInfo,
      logger: this.logger,
      endUserId: options.endUserId,
    });

    if (!llm) {
      throw new OperationsModelUnavailableError(
        `Failed to initialize hardcoded default operations model ${modelInfo.id}`
      );
    }

    this.logger.info(`Using hardcoded default operations model: ${modelInfo.id} (${modelInfo.backend})`);

    let imageModelInfo = models.find(m => m.id === defaultConfig.imageModelId);

    if (!imageModelInfo) {
      imageModelInfo = getDefaultImageModel(models);
    }

    // Image model is optional - see getOperationsModel's comment.
    const imagePick = OperationsModelService.pickWorkingImageModel(
      getLlmByModel,
      apiKeyTable,
      models,
      imageModelInfo,
      'hardcoded default operations',
      options.endUserId
    );
    imageModelInfo = imagePick.imageModelInfo;
    const imageLlm = imagePick.imageLlm;
    if (imageModelInfo) {
      this.logger.info(
        `Using hardcoded default operations image model: ${imageModelInfo.id} (${imageModelInfo.backend})`
      );
    }

    // Speech model is optional
    let speechModelInfo = models.find(m => m.id === defaultConfig.speechModelId);
    let speechLlm = null;

    if (!speechModelInfo) {
      speechModelInfo = models.find(m => m.type === 'speech-to-text');
    }

    if (!speechModelInfo) {
      this.logger.warn('No speech models available for operations - continuing without speech support');
    } else {
      speechLlm = getLlmByModel(apiKeyTable, {
        modelInfo: speechModelInfo,
        logger: this.logger,
        endUserId: options.endUserId,
      });

      if (!speechLlm) {
        this.logger.warn(
          `Failed to initialize hardcoded default operations speech model ${speechModelInfo.id} - continuing without speech support`
        );
        speechLlm = null;
      } else {
        this.logger.info(
          `Using hardcoded default operations speech model: ${speechModelInfo.id} (${speechModelInfo.backend})`
        );
      }
    }

    return {
      modelId: modelInfo.id,
      llm,
      modelInfo,
      imageModelId: imageModelInfo ? imageModelInfo.id : null,
      imageModelInfo: imageModelInfo || null,
      imageLlm,
      speechModelId: speechModelInfo ? speechModelInfo.id : null,
      speechModelInfo: speechModelInfo || null,
      speechLlm,
    };
  }

  /**
   * Get default operations model when configuration is missing
   */
  private static async getDefaultOperationsModel(options: OperationsModelOptions): Promise<OperationsModelResult> {
    const defaultConfig: OperationsModelConfig = {
      modelId: DEFAULT_OPERATIONS_TEXT_MODEL,
      imageModelId: DEFAULT_OPERATIONS_IMAGE_MODEL,
      speechModelId: DEFAULT_OPERATIONS_SPEECH_MODEL,
    };

    // Seed the default setting, but don't fail if database is unavailable. $setOnInsert:
    // this also runs when a configured model is merely unavailable here (e.g. no key for its
    // backend), and that must not overwrite the admin's choice.
    try {
      await AdminSettings.findOneAndUpdate(
        OPERATIONS_MODEL_FILTER,
        {
          $setOnInsert: {
            settingName: 'operationsModel',
            settingValue: defaultConfig,
          },
        },
        { upsert: true }
      );
    } catch (error) {
      this.logger.warn('Could not save default operations model setting to database:', error);
    }

    const dbAdapters = {
      db: { apiKeys: apiKeyRepository, adminSettings: adminSettingsRepository },
      getSettingsByNames,
    };
    const coreKeys = await apiKeyService.getEffectiveLLMApiKeys('system', dbAdapters);
    const { buildApiKeyTable, getAvailableModels, getLlmByModel } = await loadLlmAdapters();
    const apiKeyTable = buildApiKeyTable(coreKeys);
    const models = await getAvailableModels(apiKeyTable);

    const modelInfo = OperationsModelService.pickOperationsTextModelInfo(apiKeyTable, models, defaultConfig.modelId);

    const llm = getLlmByModel(apiKeyTable, {
      modelInfo,
      logger: this.logger,
      endUserId: options.endUserId,
    });

    if (!llm) {
      throw new OperationsModelUnavailableError(`Failed to initialize default operations model ${modelInfo.id}`);
    }

    this.logger.info(`Using default operations model: ${modelInfo.id} (${modelInfo.backend})`);

    let imageModelInfo = getDefaultImageModel(models);

    // Image model is optional - see getOperationsModel's comment.
    const imagePick = OperationsModelService.pickWorkingImageModel(
      getLlmByModel,
      apiKeyTable,
      models,
      imageModelInfo,
      'default operations',
      options.endUserId
    );
    imageModelInfo = imagePick.imageModelInfo;
    const imageLlm = imagePick.imageLlm;
    if (imageModelInfo) {
      this.logger.info(`Using default image model: ${imageModelInfo.id} (${imageModelInfo.backend})`);
    }

    // Speech model is optional
    const speechModelInfo = models.find(m => m.id === defaultConfig.speechModelId);
    let speechLlm = null;

    if (!speechModelInfo) {
      this.logger.warn('No speech models available for operations - continuing without speech support');
    } else {
      speechLlm = getLlmByModel(apiKeyTable, {
        modelInfo: speechModelInfo,
        logger: this.logger,
        endUserId: options.endUserId,
      });

      if (!speechLlm) {
        this.logger.warn(
          `Failed to initialize default operations speech model ${speechModelInfo.id} - continuing without speech support`
        );
        speechLlm = null;
      } else {
        this.logger.info(`Using default speech model: ${speechModelInfo.id} (${speechModelInfo.backend})`);
      }
    }

    return {
      modelId: modelInfo.id,
      llm,
      modelInfo,
      imageLlm,
      imageModelId: imageModelInfo ? imageModelInfo.id : null,
      imageModelInfo: imageModelInfo || null,
      speechLlm,
      speechModelId: speechModelInfo ? speechModelInfo.id : null,
      speechModelInfo: speechModelInfo || null,
    };
  }

  /**
   * Update the operations model configuration
   */
  static async updateOperationsModel(config: OperationsModelConfig): Promise<void> {
    try {
      await AdminSettings.findOneAndUpdate(
        OPERATIONS_MODEL_FILTER,
        {
          settingName: 'operationsModel',
          settingValue: config,
        },
        { upsert: true }
      );

      this.logger.info(`Updated operations model configuration:`, config);
    } catch (error) {
      this.logger.error('Error updating operations model:', error);
      throw new Error('Failed to update operations model configuration');
    }
  }

  /**
   * Get current operations model configuration
   */
  static async getOperationsModelConfig(): Promise<OperationsModelConfig | null> {
    try {
      const setting = await AdminSettings.findOne(OPERATIONS_MODEL_FILTER);

      return setting ? (setting.settingValue as unknown as OperationsModelConfig) : null;
    } catch (error) {
      this.logger.error('Error getting operations model config:', error);
      return null;
    }
  }
}
