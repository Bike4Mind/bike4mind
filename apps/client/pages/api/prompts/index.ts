// packages/server/api/prompts/index.ts

import { ApiKeyScope } from '@bike4mind/common';
import { Prompt, promptRepository } from '@bike4mind/database';
import { promptService } from '@bike4mind/services';
import { asyncHandler } from '@server/middlewares/asyncHandler';
import { baseApi } from '@server/middlewares/baseApi';
import { NotFoundError } from '@bike4mind/server-utils/utils/errors';
import { respond } from '@server/utils/respond';
import { promptListResponseSchema, promptResponseSchema } from '@bike4mind/common';
import qs from 'qs';
import { z } from 'zod';

const promptAdapters = { db: { prompts: promptRepository } };

const GetPrompsRequestSchema = z.object({
  id: z.string().optional(),
  tags: z.array(z.string()).optional(),
  type: z.string().optional(),
  name: z.string().optional(),
});

const CreatePromptRequestSchema = z.object({
  type: z.string(),
  name: z.string(),
  promptText: z.string(),
  tags: z.array(z.string()).optional(),
});

const handler = baseApi({
  requiredScopes: [ApiKeyScope.ADMIN],
  grandfatherLegacyKeys: true,
})
  /**
   * GET /api/prompts
   * Get prompts
   */
  .get(
    asyncHandler<unknown, unknown, unknown, Record<string, string>>(async (req, res) => {
      if (!req.ability) {
        throw new NotFoundError('Ability not found');
      }

      // Check permissions for reading prompts
      if (!req.ability.can('read', Prompt)) {
        throw new NotFoundError('Permission denied');
      }

      const { id, tags, type, name } = GetPrompsRequestSchema.parse(qs.parse(req.query));

      if (id) {
        // Get prompt by ID (throws NotFoundError -> 404 when absent)
        const prompt = await promptService.getPrompt({ id }, promptAdapters);
        return respond(res, promptResponseSchema, prompt);
      } else if (tags) {
        // Get prompts by tags
        const tagArray = Array.isArray(tags) ? tags : [tags];
        const prompts = await promptService.listPromptByTags({ tags: tagArray }, promptAdapters);
        return respond(res, promptListResponseSchema, prompts);
      } else if (type) {
        // Get prompts by type
        const prompts = await promptService.listPromptsByTypes({ type }, promptAdapters);
        return respond(res, promptListResponseSchema, prompts);
      } else if (name) {
        // Get prompts by name
        const prompts = await promptService.listPromptByName({ name }, promptAdapters);
        return respond(res, promptListResponseSchema, prompts);
      } else {
        // Get all prompts
        const prompts = await Prompt.find();
        return respond(
          res,
          promptListResponseSchema,
          prompts.map(prompt => prompt.toJSON())
        );
      }
    })
  )
  /**
   * POST /api/prompts
   */
  .post(
    asyncHandler(async (req, res) => {
      // Same Prompt permission model as GET (read) and PUT/DELETE (see ability.ts):
      // admin or developer. Previously the create route had NO check at all, so any
      // authenticated user could write to the shared prompt library.
      if (!req.ability) {
        throw new NotFoundError('Ability not found');
      }
      if (!req.ability.can('create', Prompt)) {
        throw new NotFoundError('Permission denied');
      }

      const newPromptData = CreatePromptRequestSchema.parse(req.body);
      const { type, name, promptText, tags } = newPromptData;

      const newPrompt = await promptService.createPrompt({ type, name, promptText, tags: tags ?? [] }, promptAdapters);

      return respond(res, promptResponseSchema, newPrompt, 201);
    })
  );

export const config = {
  api: {
    externalResolver: true,
  },
};

export default handler;
