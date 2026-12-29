/**
 * The production tool config behind the one-click Studio actions (pages/api/studio/compositions/[id]/actions.ts).
 * Same jobs as a Direct run (apps/workers agentExecutor.productionToolConfig.ts), minus the per-run caps: a click
 * starts one shot's takes or clip, or one audio part, and each job holds and settles its own credits. There is no
 * Quest, so the client's run id scopes the job keys, and a call hands back within the API Lambda's 60 s budget.
 */
import { IMAGE_MODEL_CATALOG, referenceImageState, type GenerationJobState, type ImageModels } from '@bike4mind/common';
import { generationJobRepository } from '@bike4mind/database';
import { studioCompositionService } from '@bike4mind/services';
import { resolveJobOwner } from '@bike4mind/services/generationJobs';
import { createImageJobs } from '@bike4mind/services/imageJobs';
import type { ProductionJobView, ProductionToolConfig } from '@bike4mind/services/llm/tools';
import { buildAudioToolJobs } from '@bike4mind/server-utils/generationJobs/audioJobWiring';
import { withJobOrigin, type RequestOrigin } from '@bike4mind/server-utils/generationJobs/requestOrigin';
import {
  getCreateImageJobsDeps,
  getCreateMusicJobDeps,
  getCreateVideoJobDeps,
  getImageJobDeps,
  getMusicJobDeps,
  getVideoJobDeps,
} from '@bike4mind/server-utils/generationJobs/wiring';
import { listUsableImageModels } from '@bike4mind/server-utils/imageGenerations/listUsableImageModels';
import { buildMusicToolConfig } from '@bike4mind/server-utils/musicGenerations/buildMusicToolConfig';
import { buildVideoToolConfig } from '@bike4mind/server-utils/videoGenerations/buildVideoToolConfig';
import { studioCompositionAdapters } from './studioCompositionAdapters';

// Under the 60 s server Lambda timeout (infra/web.ts), with room to save what finished and answer.
export const ACTION_CALL_BUDGET_MS = 40_000;
const ACTION_WAIT_MS = 25_000;
const ACTION_INPUT_READY_MS = 15_000;

type JobRecord = {
  id: string;
  requestedBy: string;
  state: GenerationJobState;
  payload?: { output?: { fileId?: string; durationSeconds?: number } };
  error?: { code?: string; message: string };
};

const toJobView = (job: JobRecord): ProductionJobView => ({
  id: job.id,
  state: job.state,
  ...(job.payload?.output?.fileId && { fileId: job.payload.output.fileId }),
  ...(job.payload?.output?.durationSeconds !== undefined && { durationSeconds: job.payload.output.durationSeconds }),
  ...(job.error && { error: { code: job.error.code ?? 'job_failed', message: job.error.message } }),
});

const takesReference = (model: string): boolean =>
  model in IMAGE_MODEL_CATALOG &&
  (IMAGE_MODEL_CATALOG[model as ImageModels].modes.generate?.inputs.reference?.max ?? 0) > 0;

export type ProductionActionConfigInput = {
  userId: string;
  runId: string;
  /** Only the media the action needs are wired; the others stay null. */
  needs: { image?: boolean; video?: boolean; music?: boolean; audio?: boolean };
  /** The org the actions bill; the caller's model access rules for it decide which video and music models are offered. */
  organizationId?: string | null;
  /** Stored on each job the action starts. */
  origin?: RequestOrigin;
  now?: number;
};

export async function buildProductionActionConfig({
  userId,
  runId,
  needs,
  organizationId,
  origin,
  now = Date.now(),
}: ProductionActionConfigInput): Promise<ProductionToolConfig> {
  const adapters = studioCompositionAdapters;
  const [imageModels, video, music] = await Promise.all([
    needs.image
      ? listUsableImageModels(
          userId,
          Object.keys(IMAGE_MODEL_CATALOG)
            .filter(takesReference)
            .map(id => ({ id, name: id })),
          getImageJobDeps()
        ).then(models => models.map(model => model.id))
      : Promise.resolve([] as string[]),
    needs.video
      ? buildVideoToolConfig(userId, {
          availability: getVideoJobDeps(),
          createDeps: getCreateVideoJobDeps(origin),
          caller: { organizationId },
        })
      : Promise.resolve(null),
    needs.music
      ? buildMusicToolConfig(userId, {
          availability: getMusicJobDeps(),
          createDeps: getCreateMusicJobDeps(origin),
          caller: { organizationId },
        })
      : Promise.resolve(null),
  ]);
  return {
    compositions: {
      get: id => studioCompositionService.getComposition(userId, adapters, id),
      update: (id, patch) => studioCompositionService.updateComposition(userId, adapters, id, patch),
    },
    image: needs.image
      ? {
          selection: undefined,
          createJobs: input =>
            createImageJobs(input, {
              ...getCreateImageJobsDeps(),
              ...(origin && { repository: withJobOrigin(generationJobRepository, origin) }),
            }),
        }
      : null,
    imageModels,
    video,
    music,
    audio: needs.audio ? { jobs: buildAudioToolJobs(undefined, origin) } : null,
    findJobs: async ids => {
      const jobs = (await Promise.all(ids.map(id => generationJobRepository.findById(id)))) as (JobRecord | null)[];
      return jobs.filter((job): job is JobRecord => job?.requestedBy === userId).map(toJobView);
    },
    findJobByKey: async (user, idempotencyKey) => {
      const { ownerType, ownerId } = resolveJobOwner(user);
      const job = (await generationJobRepository.findByIdempotencyKey(
        ownerType,
        ownerId,
        idempotencyKey
      )) as JobRecord | null;
      return job?.requestedBy === userId ? toJobView(job) : null;
    },
    referenceImages: async ids => {
      if (ids.length === 0) return new Map();
      const files = await adapters.db.fabFiles.findAccessibleInIds([...ids], { userId });
      return new Map(
        files.flatMap(file => {
          const state = referenceImageState(file, userId);
          return state ? [[file.id, state] as const] : [];
        })
      );
    },
    runId,
    jobScope: `action:${runId}`,
    waitTimeoutMs: ACTION_WAIT_MS,
    inputReadyTimeoutMs: ACTION_INPUT_READY_MS,
    deadlineAt: now + ACTION_CALL_BUDGET_MS,
  };
}
