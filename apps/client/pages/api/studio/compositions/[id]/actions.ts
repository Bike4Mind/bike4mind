/**
 * POST /api/studio/compositions/:id/actions - run one one-click AI action on a production (regenerate or animate a
 *   shot, regenerate the voiceover, change the music, add sound effects) without a chat turn. It runs the matching
 *   production tool for that item only and saves what finished onto the production. Answers `pending` while jobs
 *   still run: the client calls again with the same runId until `done`.
 *
 * Studio only, behind the EnableStudioProductions flag, with no public contract. Each generation job holds and
 * settles its own credits, billed to the caller's active organization or personal credits.
 */
import { z } from 'zod';
import {
  ProductionActionRequestSchema,
  ProductionActionResponseSchema,
  StudioCompositionIdSchema,
} from '@bike4mind/common';
import { studioCompositionService } from '@bike4mind/services';
import { productionAddAudioTool, productionGenerateShotTool, type ToolContext } from '@bike4mind/services/llm/tools';
import { requireStudioFeature } from '@bike4mind/server-utils/middlewares/studioFeatureFlag';
import { assertAiAccessAllowed } from '@bike4mind/server-utils/auth/assertAiAccessAllowed';
import { requestOrigin } from '@bike4mind/server-utils/generationJobs/requestOrigin';
import { baseApi } from '@server/middlewares/baseApi';
import { asyncHandler } from '@server/middlewares/asyncHandler';
import { csrfProtection } from '@server/middlewares/csrfProtection';
import { perUserRateLimit } from '@server/middlewares/perUserRateLimit';
import { resolveMediaBillingOrgId } from '@server/billing/resolveMediaBillingOrgId';
import { buildProductionActionConfig } from '@server/studio/productionActionConfig';
import { ProductionActionRefusal, readToolResult, toolCallFor } from '@server/studio/productionActions';
import { studioCompositionAdapters } from '@server/studio/studioCompositionAdapters';
import { respond } from '@server/utils/respond';

const IdQuerySchema = z.object({ id: StudioCompositionIdSchema });
const NOT_FOUND = { error: 'not_found', message: 'Composition not found' };

const TOOLS = {
  production_generate_shot: productionGenerateShotTool,
  production_add_audio: productionAddAudioTool,
} as const;

const handler = baseApi({ auth: 'jwtOnly' })
  .use(requireStudioFeature('productions'))
  .use(csrfProtection())
  .post(
    perUserRateLimit('POST /api/studio/compositions/[id]/actions'),
    asyncHandler(async (req, res) => {
      assertAiAccessAllowed(req.user);
      const query = IdQuerySchema.safeParse(req.query);
      if (!query.success) return res.status(404).json(NOT_FOUND);
      const body = ProductionActionRequestSchema.safeParse(req.body);
      if (!body.success) return res.status(400).json({ error: 'invalid_request', issues: body.error.issues });
      const { action, runId } = body.data;
      const composition = await studioCompositionService.getComposition(
        req.user.id,
        studioCompositionAdapters,
        query.data.id
      );
      try {
        const call = toolCallFor(action, composition);
        const organizationId = await resolveMediaBillingOrgId(req, undefined);
        const config = await buildProductionActionConfig({
          userId: req.user.id,
          runId,
          organizationId,
          origin: requestOrigin(req),
          needs: {
            image: action.kind === 'regenerate_shot',
            video: action.kind === 'animate_shot',
            music: action.kind === 'change_music',
            audio: action.kind === 'regenerate_voiceover' || action.kind === 'add_sound_effects',
          },
        });
        // No Quest and no chat: progress reaches the client through its re-calls, not status updates.
        const context = {
          userId: req.user.id,
          user: req.user,
          logger: req.logger,
          ...(organizationId && { organizationId }),
          statusUpdate: async () => undefined,
        } as unknown as Omit<ToolContext, 'config'>;
        const raw = await TOOLS[call.tool].implementation(context, config).toolFn(call.args);
        return respond(res, ProductionActionResponseSchema, readToolResult(raw));
      } catch (error) {
        if (error instanceof ProductionActionRefusal) return res.status(422).json({ error: error.message });
        throw error;
      }
    })
  );

export const config = {
  api: { externalResolver: true },
};

export default handler;
