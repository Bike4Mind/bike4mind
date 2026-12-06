import { StandardUnit } from '@aws-sdk/client-cloudwatch';
import { emitModalGenerationMetrics } from '@bike4mind/server-utils/utils/cloudwatch';
import { decryptToken } from '@bike4mind/server-utils/security/tokenEncryption';
import { adminSettingsRepository, releaseNoteRepository, slackDevWorkspaceRepository } from '@bike4mind/database';
import { getSettingsByNames } from '@bike4mind/utils';
import {
  ChatModels,
  parseReleaseNotesConfig,
  type ReleaseNote,
  type ReleaseNotesConfig,
  type ReleaseNotesJobPayload,
} from '@bike4mind/common';
import type { Logger } from '@bike4mind/observability';
import { isPlatformCompletionAccountingError } from '@bike4mind/services';
import {
  createReleaseNotesCompleter,
  triageReleaseNotes,
  writeReleaseNotes,
  type ReleaseNoteDraft,
  type TokenUsage,
} from './releaseNotes/generate';
import { finalizeReleaseNote } from './releaseNotes/finalize';
import { ReleaseNotesRun, RELEASE_NOTES_BUDGET_MS, type ReleaseNotesRuntime } from './releaseNotes/accounting';

const SETTING_NAME = 'releaseNotesConfig';
const MS_PER_HOUR = 60 * 60 * 1000;
const TOKENS_PER_MILLION = 1_000_000;
// Under the 5-minute Lambda timeout in infra/queues.ts, so a slow LLM still fails here and emits the Failure metric.
export const GENERATION_BUDGET_MS = RELEASE_NOTES_BUDGET_MS;
// Leaves the post inside the Lambda timeout after a full generation budget; a hang would retry and re-announce.
const SLACK_TIMEOUT_MS = 15_000;
// The first editorial draft plus one rewrite.
const MAX_EDITORIAL_ATTEMPTS = 2;

// USD per 1M tokens. Unknown models price high on purpose so the EstimatedCost alarm notices them.
const MODEL_PRICING: Record<string, { input: number; output: number }> = {
  [ChatModels.GPT4o_MINI]: { input: 0.15, output: 0.6 },
  [ChatModels.GPT6_LUNA]: { input: 0.1, output: 0.5 },
  [ChatModels.CLAUDE_4_5_HAIKU_BEDROCK]: { input: 0.8, output: 4.0 },
};
const FALLBACK_PRICING = { input: 3.0, output: 15.0 };

const estimateCost = (modelId: string, usage: TokenUsage): number => {
  const price = MODEL_PRICING[modelId] ?? FALLBACK_PRICING;
  return (usage.inputTokens * price.input + usage.outputTokens * price.output) / TOKENS_PER_MILLION;
};

async function loadConfig(logger: Logger): Promise<ReleaseNotesConfig | null> {
  const settings = await getSettingsByNames([SETTING_NAME], { adminSettings: adminSettingsRepository }, { logger });
  const parsed = parseReleaseNotesConfig(settings[SETTING_NAME]);
  if (!parsed.success) {
    logger.warn(`[releaseNotes] ${SETTING_NAME} is malformed; treating as disabled`, { issues: parsed.error.issues });
    return null;
  }
  return parsed.data;
}

const CATEGORY_LABEL: Record<ReleaseNote['items'][number]['category'], string> = {
  new: 'New',
  improved: 'Improved',
  fixed: 'Fixed',
};

// Slack mrkdwn control characters; escaping them keeps model output from forming <!channel> or links.
const escapeSlack = (text: string): string => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

function buildSlackText(note: ReleaseNote, releaseUrl: string, omittedPrs: number[], heldForReview: boolean): string {
  const hours = Math.max(0, Math.round((note.publishAt.getTime() - Date.now()) / MS_PER_HOUR));
  const status = heldForReview
    ? 'The generated headline and summary hit the release-notes denylist, so the note is stored hidden. Finish it in the admin Release Notes tab to publish it.'
    : note.status === 'hidden'
      ? 'No customer-facing changes; stored hidden and will not publish.'
      : `Goes live in ${hours}h (${note.publishAt.toISOString()}). Edit it before then to change or hide it.`;
  const lines = [`*Release notes for <${releaseUrl}|${escapeSlack(note.releaseTag)}>*`, status];
  if (omittedPrs.length > 0) {
    const numbers = omittedPrs.map(n => `#${n}`).join(', ');
    lines.push(`Triage could not classify PRs ${numbers}, so they are left out. Add them if customers would notice.`);
  }
  // A hidden note's headline and summary describe the items that were dropped.
  if (note.status !== 'hidden') {
    if (note.headline) lines.push('', `*${escapeSlack(note.headline)}*`);
    if (note.summary) lines.push(escapeSlack(note.summary));
  }
  for (const item of note.items) lines.push(`- [${CATEGORY_LABEL[item.category]}] ${escapeSlack(item.text)}`);
  return lines.join('\n');
}

/** Best effort: the note is already stored, so a Slack problem only warns and never fails the message. */
async function postToSlack(
  note: ReleaseNote,
  releaseUrl: string,
  omittedPrs: number[],
  heldForReview: boolean,
  config: ReleaseNotesConfig,
  logger: Logger
): Promise<void> {
  if (!config.slackTeamId || !config.slackChannelId) {
    logger.info('[releaseNotes] no Slack target configured; skipping announcement');
    return;
  }
  try {
    const workspace = await slackDevWorkspaceRepository.findBySlackTeamIdWithToken(config.slackTeamId);
    const token = decryptToken(workspace?.slackBotToken);
    if (!token) {
      logger.warn('[releaseNotes] no Slack bot token for the configured workspace; skipping announcement');
      return;
    }
    const response = await fetch('https://slack.com/api/chat.postMessage', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        channel: config.slackChannelId,
        text: buildSlackText(note, releaseUrl, omittedPrs, heldForReview),
        unfurl_links: false,
        unfurl_media: false,
      }),
      signal: AbortSignal.timeout(SLACK_TIMEOUT_MS),
    });
    const result = (await response.json()) as { ok: boolean; error?: string };
    if (!result.ok) logger.warn('[releaseNotes] Slack announcement rejected', { error: result.error });
  } catch (err) {
    logger.warn('[releaseNotes] Slack announcement failed', {
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

type GenerationOutcome = {
  note: ReleaseNote;
  preserved: boolean;
  heldForReview: boolean;
  omittedPrs: number[];
  usage: TokenUsage;
  modelId: string;
};

/**
 * Generates, finalizes and stores the note. A denylist hit or generic copy in the headline or summary gets
 * one editorial rewrite; triage is not repeated. A rewrite can introduce a denylist hit the previous draft
 * did not have, in which case the previous draft is finalized instead (with its generic headline replaced).
 * When both drafts hit the denylist, the rewrite's headline is rebuilt from its surviving items, or the
 * note is stored hidden for an admin to finish, so one blocked sentence never costs the release its note.
 */
async function generateAndStore(
  payload: ReleaseNotesJobPayload,
  config: ReleaseNotesConfig,
  logger: Logger,
  run: ReleaseNotesRun
): Promise<GenerationOutcome> {
  const { complete, modelId } = await createReleaseNotesCompleter(config, logger, run);
  const triage = await triageReleaseNotes(payload.prs, complete, { logger });
  const usage: TokenUsage = { ...triage.usage };

  let feedback: string[] = [];
  let previousDraft: ReleaseNoteDraft | undefined;
  for (let attempt = 0; attempt < MAX_EDITORIAL_ATTEMPTS; attempt++) {
    const generated = await writeReleaseNotes(payload.prs, triage.notes, complete, {
      editorialFeedback: feedback,
      editorialAttempt: attempt,
      logger,
    });
    usage.inputTokens += generated.usage.inputTokens;
    usage.outputTokens += generated.usage.outputTokens;

    const lastAttempt = attempt === MAX_EDITORIAL_ATTEMPTS - 1;
    let result = finalizeReleaseNote(generated.draft, payload, config, logger, { lastAttempt });
    feedback = result.kind === 'repair' ? result.reasons : [];
    // The rewrite can hit the denylist even though the earlier draft did not. Keep the earlier draft
    // (finalized with the generic-headline fallback) rather than losing the note it could have produced.
    if (result.kind === 'repair' && lastAttempt && previousDraft) {
      result = finalizeReleaseNote(previousDraft, payload, config, logger, { lastAttempt: true });
    }
    // Both drafts hit the denylist: build the copy from the rewrite's items rather than fail the release.
    if (result.kind === 'repair' && lastAttempt) {
      result = finalizeReleaseNote(generated.draft, payload, config, logger, {
        lastAttempt: true,
        rebuildDeniedCopy: true,
      });
    }
    if (result.kind === 'ok') {
      await run.saveFinal({
        note: result.note,
        heldForReview: result.heldForReview,
        omittedPrs: triage.omitted,
        usage,
        modelId,
      });
      return {
        note: result.note,
        preserved: false,
        heldForReview: result.heldForReview,
        omittedPrs: triage.omitted,
        usage,
        modelId,
      };
    }
    previousDraft = generated.draft;
  }
  // Unreachable: the last attempt always finalizes with rebuildDeniedCopy, which never asks for a repair.
  throw new Error(`[releaseNotes] no note was finalized for ${payload.releaseTag}`);
}

export async function runReleaseNotesJob(
  payload: ReleaseNotesJobPayload,
  logger: Logger,
  runtime: ReleaseNotesRuntime
): Promise<void> {
  logger.updateMetadata({ releaseTag: payload.releaseTag });
  const environment = runtime.stage;
  const startedAt = Date.now();
  let run: ReleaseNotesRun | null | undefined;
  try {
    const currentConfig = await loadConfig(logger);
    run = await ReleaseNotesRun.acquire(payload, currentConfig, runtime);
    if (!run) {
      logger.info(`[releaseNotes] ${SETTING_NAME} is disabled; skipping ${payload.releaseTag}`);
      return;
    }
    if (run.completed) return;
    if (!currentConfig?.enabled) {
      await run.complete();
      logger.info('[releaseNotes] accounting recovered; generation is disabled');
      return;
    }
    const config = run.config;
    const edited = await releaseNoteRepository.findOne({ releaseTag: payload.releaseTag });
    if (edited?.editedAt) {
      await run.complete();
      logger.info('[releaseNotes] accounting recovered; preserving the human-edited note');
      return;
    }
    const generated = run.result
      ? { ...run.result, preserved: false }
      : await generateAndStore(payload, config, logger, run);
    const stored = await releaseNoteRepository.upsertGenerated(generated.note);
    const outcome = { ...generated, note: stored.note, preserved: stored.preserved };
    const { note, preserved, heldForReview, omittedPrs, usage, modelId } = outcome;
    if (preserved) {
      logger.info('[releaseNotes] stored note was edited by a human; kept it and skipped the announcement');
    } else if (await run.shouldAnnounce()) {
      await postToSlack(note, payload.releaseUrl, omittedPrs, heldForReview, config, logger);
      await run.announced();
    }
    await emitModalGenerationMetrics([
      {
        name: 'Success',
        value: 1,
        dimensions: { environment, releaseTag: payload.releaseTag, repository: 'release-notes' },
        unit: StandardUnit.Count,
      },
      {
        name: 'Duration',
        value: Date.now() - startedAt,
        dimensions: { environment, releaseTag: payload.releaseTag },
        unit: StandardUnit.Milliseconds,
      },
      { name: 'InputTokens', value: usage.inputTokens, dimensions: { environment, modelId }, unit: StandardUnit.Count },
      {
        name: 'OutputTokens',
        value: usage.outputTokens,
        dimensions: { environment, modelId },
        unit: StandardUnit.Count,
      },
      {
        name: 'EstimatedCost',
        value: estimateCost(modelId, usage),
        dimensions: { environment, modelId },
        unit: StandardUnit.None,
      },
    ]);
    await run.complete();
  } catch (error) {
    if (
      isPlatformCompletionAccountingError(error) &&
      ['provider_usage_unresolved', 'manual_recovery_required'].includes(error.reason)
    ) {
      logger.warn('[releaseNotes] release generation needs operator recovery', {
        reason: error.reason,
        releaseTag: payload.releaseTag,
        generationId: payload.generationId,
        providerCallId: error.providerCallId,
        recovery:
          'Inspect unresolved provider spend before deliberately enqueueing a fresh generationId; retrying this intent will not repeat the uncertain call.',
      });
    }
    try {
      if (run) await run.retryable();
    } catch (recoveryError) {
      logger.warn('[releaseNotes] execution ownership requires recovery', { error: recoveryError });
    }
    try {
      await emitModalGenerationMetrics([
        {
          name: 'Failure',
          value: 1,
          dimensions: {
            environment,
            releaseTag: payload.releaseTag,
            errorType: isPlatformCompletionAccountingError(error)
              ? error.reason
              : error instanceof Error
                ? error.name
                : 'UnknownError',
          },
          unit: StandardUnit.Count,
        },
      ]);
    } catch (metricError) {
      logger.warn('[releaseNotes] failure metric could not be emitted', { error: metricError });
    }
    throw error;
  }
}
