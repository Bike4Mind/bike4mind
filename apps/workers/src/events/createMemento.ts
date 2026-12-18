import type { Context } from 'aws-lambda';
import type { Logger } from '@bike4mind/observability';
import {
  type BoundEmbeddingModel,
  bindEmbeddingModel,
  buildEmbeddingRegistry,
  embedOne,
  embeddingBackendForModel,
  resolveEmbeddingCredentials,
} from '@bike4mind/utils/embeddingProviders';
import { withEventContext } from '@workers/utils/eventContext';
import { LLMEvents } from '@bike4mind/server-utils/utils/eventBus';
import { apiKeyRepository, adminSettingsRepository, Memento, sessionRepository } from '@bike4mind/database';
import { getSettingsByNames } from '@bike4mind/utils';

import {
  ChatModels,
  MEMENTO_EMBEDDING_ID,
  MEMENTO_EMBEDDING_MODEL,
  toMementoVector,
  MementoTier,
  MementoType,
  isTemporarySession,
} from '@bike4mind/common';
import { getAvailableModels } from '@bike4mind/llm-adapters';
import { apiKeyService, mementoService } from '@bike4mind/services';
import { MementoEvaluationService } from '@bike4mind/services/llm';
import { isMementosV2Enabled, writeFactToLedger } from '@bike4mind/server-utils/memory/mementoLedgerMirror';
import { generateMementoSummaryEmbedding } from '@bike4mind/server-utils/utils/mementoEmbedding';
import { recordSessionOperationalUsage } from '@workers/events/recordSessionOperationalUsage';
import { createMementoFailureObserver } from './mementoFailureObserver';
import { payerCanFundSessionOperation } from '@workers/events/sessionOperationalCreditGate';

const { findMostSimilarMemento } = mementoService;

const handleMemento = async (
  event: Parameters<Parameters<typeof withEventContext>[0]>[0],
  logger: Logger,
  remainingTimeInMillis?: () => number
) => {
  // The crypto-shred fence for the V2 write, captured HERE rather than at the write. Everything
  // between this line and the ledger append - the fact extraction LLM call, the embedding call - is
  // work this job owns, and an erase landing inside that window must refuse the write. Stamping it at
  // the write instead would put the fence AFTER the erase and let the fact land anyway.
  const jobStartedAt = new Date();
  const { userId, prompt, model, sessionId, questId, ...flags } = LLMEvents.CompletionCompleted.schema.parse(
    event.properties
  );

  // WHICH pipelines capture this turn. The publisher resolves both (it is the only place that sees the
  // user's opt-ins AND the admin override) - but an event in flight from before those fields existed
  // has neither, and could only have come from the V1-gated publisher, so a missing `enableMementos`
  // reads as true.
  const writeV1 = flags.enableMementos ?? true;
  const writeV2 = flags.enableMementosV2 ?? (await isMementosV2Enabled(userId).catch(() => false));

  if (!writeV1 && !writeV2) {
    logger.info('Neither memento pipeline is enabled for this user, skipping');
    return;
  }

  // Every memento write (chat, agent runs, Slack) arrives through this event, so this is where a
  // temporary session is refused even if a publisher forgot to gate it.
  if (sessionId && isTemporarySession(await sessionRepository.findById(sessionId))) {
    logger.info('Temporary session, skipping memento extraction');
    return;
  }

  // Deliberately NOT logging `prompt` or the extracted summaries: they are the exact plaintext V2
  // encrypts, and logs have their own retention outside the crypto-shred boundary - a shred that
  // destroys the DEK would leave the fact readable in log storage. Counts and ids only.
  logger.updateMetadata({
    userId,
    model,
    sessionId,
    questId,
    writeV1,
    writeV2,
  });

  const apiKeyTable = await apiKeyService.getEffectiveLLMApiKeys(
    userId,
    {
      db: {
        apiKeys: apiKeyRepository,
        adminSettings: adminSettingsRepository,
      },
      getSettingsByNames,
    },
    { logger }
  );

  // Extraction runs on the chat turn's model, not the operations model, so that is the model whose
  // price can waive a zero-balance refusal.
  const resolveModelInfo = async () => {
    const modelInfo = (await getAvailableModels(apiKeyTable)).find(candidate => candidate.id === model);
    if (!modelInfo) throw new Error(`Memento model "${model}" is not available`);
    return modelInfo;
  };
  if (
    !(await payerCanFundSessionOperation({
      payerId: userId,
      operation: 'memento extraction',
      resolveModelInfo,
      logger,
    }))
  )
    return;

  // STEP 1: Evaluate the prompt into distinct facts. The fact-style extraction prompt is a V2 change:
  // with V2 off the extraction uses the original prompt, so a flag-off V1 user's mementos are unchanged.
  const mementoEvaluator = new MementoEvaluationService(logger);
  const evaluations = await mementoEvaluator.evaluate({
    apiKeyTable,
    model: model as ChatModels,
    prompt,
    endUserId: userId,
    factStyle: writeV2,
    onFailureUsage: createMementoFailureObserver({
      userId,
      logger,
      remainingTimeInMillis,
    }),
    onUsage: ({ modelInfo, completionInfo, startTime }) =>
      recordSessionOperationalUsage({
        operation: 'memento',
        userId,
        sessionId,
        modelId: model,
        modelInfo,
        completionInfo,
        startTime,
        logger,
      }),
  });

  if (!evaluations || evaluations.length === 0) {
    logger.info('Memento evaluation returned null or empty (not personally significant), skipping creation');
    return;
  }

  logger.updateMetadata({ evaluationsCount: evaluations.length });

  // The V2 write. When V1 is also on the two run side by side (a flip back to V1 loses nothing); when
  // V1 is OFF this is the only thing that persists the fact, which is what makes V2 standalone.
  //
  // Best-effort ONLY while V1 is also writing - if V2 is the sole pipeline, a swallowed failure would
  // mean the user told us something and we quietly dropped it, so it must surface.
  const sources = [sessionId, questId].filter((x): x is string => Boolean(x));
  const writeToLedger = async (summary: string, embedding?: number[]) => {
    if (!writeV2) return;
    try {
      // A `false` return is a REFUSAL, not a failure: the user erased their memory while this
      // extraction was already in flight, so declining to write is the correct outcome. It must not
      // take the throw path below - doing so would fail this background job (and eventually DLQ it)
      // for behaving correctly, and would report an erase as an outage.
      const written = await writeFactToLedger({ userId, summary, sources, embedding, startedAt: jobStartedAt });
      if (!written) {
        logger.info('Mementos V2: ledger write declined - memory was erased after this extraction began');
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (!writeV1) throw new Error(`Mementos V2 is the only enabled pipeline and its write failed: ${message}`);
      logger.warn('Mementos V2: ledger write failed (V1 memento unaffected)', { error: message });
    }
  };

  // STEP 2: V2 embedding service. The ledger is its OWN corpus, pinned to MEMENTO_EMBEDDING_MODEL and
  // independent of the admin `defaultEmbeddingModel` that governs V1/FAB. A missing key degrades to a
  // vector-less ledger write (the fact stays lexically recallable and the re-embed backfill vectorizes
  // it later) rather than dropping the fact.
  let v2BoundEmbeddingModel: BoundEmbeddingModel | null = null;
  if (writeV2) {
    const v2Provider = embeddingBackendForModel(MEMENTO_EMBEDDING_MODEL);
    const { config: v2Config, missing: v2KeyMissing } = resolveEmbeddingCredentials(v2Provider, apiKeyTable);
    if (v2KeyMissing) {
      logger.warn(
        `No ${v2Provider} API key for the V2 ledger embedding (${MEMENTO_EMBEDDING_MODEL}); writing facts WITHOUT a vector. They stay lexically recallable, and the re-embed backfill will vectorize them once a key is present.`
      );
    } else {
      v2BoundEmbeddingModel = bindEmbeddingModel(buildEmbeddingRegistry(v2Config), MEMENTO_EMBEDDING_MODEL);
    }
  }

  // STEP 3: Existing HOT mementos for V1 de-dup (V1 only - a V2-only user has none; V2 de-dups against
  // its own ledger inside writeFactToLedger).
  const SIMILARITY_THRESHOLD = 0.88;
  const existingMementos = writeV1
    ? await Memento.find({ userId, tier: MementoTier.HOT }).select(
        'summary embedding weight lastAccessedAt fullContent tags'
      )
    : [];

  logger.debug(`Retrieved ${existingMementos.length} existing HOT mementos for similarity checking`);

  // STEP 4: Process each evaluation
  let createdCount = 0;
  let updatedCount = 0;

  for (const evaluation of evaluations) {
    logger.debug('Processing evaluation', { importance: evaluation.importance });

    // V2 persists the fact on its own terms - its own subject resolution and its own semantic de-dup
    // against its own ledger, in the 3-small space. It does not wait on, or read, anything V1 does below.
    if (writeV2) {
      const v2Embedding = v2BoundEmbeddingModel
        ? toMementoVector(await embedOne(v2BoundEmbeddingModel, evaluation.summary))
        : undefined;
      await writeToLedger(evaluation.summary, v2Embedding);
    }

    if (!writeV1) {
      createdCount++;
      continue;
    }

    // V1 memento write: admin-default embedding, 0.88 cosine de-dup, no model stamp. Embed the summary,
    // not the raw prompt - the summary is the actual personal info. The shared helper (also used by the
    // manual create endpoint) adds the Ollama provider and returns null when no embedding provider is
    // available, degrading to an un-embedded memento rather than failing.
    const summaryEmbedding = await generateMementoSummaryEmbedding(evaluation.summary, {
      apiKeyTable,
      logger,
    });

    // Without an embedding we can't similarity-match against existing HOT mementos;
    // skip the dedup step and create a standalone memento below.
    if (summaryEmbedding) {
      const { memento: mostSimilarMemento, similarity: highestSimilarity } = findMostSimilarMemento(
        summaryEmbedding,
        existingMementos
      );

      // STEP 5: Handle similar personal information - update existing memento
      if (highestSimilarity >= SIMILARITY_THRESHOLD && mostSimilarMemento) {
        logger.info('Similar personal information found, updating existing memento', {
          existingMementoId: mostSimilarMemento.id,
          similarity: highestSimilarity.toFixed(3),
        });

        const newWeight = Math.max(mostSimilarMemento.weight, evaluation.importance * 100);
        const updatedFullContent = `${mostSimilarMemento.fullContent}\n\n[Update]: ${prompt}`;

        const mergedTags = Array.from(new Set([...(mostSimilarMemento.tags || []), ...(evaluation.tags || [])]));

        await Memento.updateOne(
          { _id: mostSimilarMemento.id },
          {
            $set: {
              summary: evaluation.summary,
              fullContent: updatedFullContent, // append new prompt to history
              embedding: summaryEmbedding,
              embeddingModel: MEMENTO_EMBEDDING_ID,
              weight: newWeight,
              lastAccessedAt: new Date(),
              tags: mergedTags,
            },
          }
        );

        logger.info('Successfully updated existing memento with new information', {
          mementoId: mostSimilarMemento.id,
          newWeight,
        });

        updatedCount++;
        continue;
      }

      logger.debug(
        `No similar personal information found (highest similarity: ${highestSimilarity.toFixed(3)}), creating new memento`
      );
    }

    // STEP 6: No duplicate (or no embedding available) - create new memento
    const memento = await Memento.create({
      userId,
      sessionId,
      questId,
      type: MementoType.PROMPT,
      tier: MementoTier.HOT,
      weight: evaluation.importance * 100, // Scale 1-10 importance to 100-1000
      summary: evaluation.summary,
      fullContent: prompt,
      tags: evaluation.tags || [],
      ...(summaryEmbedding ? { embedding: summaryEmbedding, embeddingModel: MEMENTO_EMBEDDING_ID } : {}),
      lastAccessedAt: new Date(),
    });

    logger.info('Successfully created memento', {
      mementoId: memento.id,
      importance: evaluation.importance,
      weight: memento.weight,
      embeddingLength: summaryEmbedding?.length ?? 0,
    });

    createdCount++;

    // Only embedded mementos participate in the in-batch similarity checks.
    if (summaryEmbedding) existingMementos.push(memento);
  }

  logger.info('Completed processing all memento evaluations', {
    total: evaluations.length,
    created: createdCount,
    updated: updatedCount,
  });
};

export const handler = async (
  event: Parameters<ReturnType<typeof withEventContext>>[0],
  context?: Pick<Context, 'getRemainingTimeInMillis'>
) => {
  const remainingTimeInMillis =
    typeof context?.getRemainingTimeInMillis === 'function'
      ? context.getRemainingTimeInMillis.bind(context)
      : undefined;
  return withEventContext((event, logger) => handleMemento(event, logger, remainingTimeInMillis))(event);
};
