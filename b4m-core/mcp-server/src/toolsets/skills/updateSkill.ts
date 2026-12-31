import { SKILL_MD_MAX_CHARS } from '@bike4mind/common';
import { z } from 'zod';
import { objectIdSchema } from '../../ids';
import { rateLimitMessage } from '../../rateLimit';
import { envelope, fail, ok } from '../../results';
import { defineTool } from '../../tool';
import { apiError, forbidden, SKILL_NOT_FOUND, SKILLS_SCOPE, str } from './shared';

const NEXT_STEP =
  'Any Skill Market listing of this skill is unchanged. Call submit_skill_version to submit this content as its ' +
  'next version.';

export const updateSkill = defineTool({
  name: 'update_skill',
  title: 'Update a skill',
  description:
    "Replaces a skill's content with a full SKILL.md; get_skill returns the current one. Frontmatter fields the new " +
    'file leaves out are cleared, a different name needs allow_rename, and supporting files are kept. The change ' +
    'reaches everyone the skill is shared with at once. It does not update a Skill Market listing: call ' +
    "submit_skill_version for that. A skill shared or listed beyond this key's exposure ceiling is refused.",
  toolset: 'skills',
  scope: SKILLS_SCOPE,
  annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
  inputSchema: {
    skill_id: objectIdSchema.describe('A skill id from list_skills.'),
    skill_md: z
      .string()
      .min(1)
      .max(SKILL_MD_MAX_CHARS)
      .describe('The full replacement SKILL.md: YAML frontmatter (name, description, ...) and the markdown body.'),
    allow_rename: z.boolean().optional().describe('Apply a frontmatter name that differs from the current one.'),
  },
  outputSchema: envelope(
    z.object({
      id: z.string(),
      name: z.string(),
      url: z.string(),
      updated_at: z.string(),
      dropped_fields: z.array(z.string()).describe('Frontmatter keys Bike4Mind skills have no field for; ignored.'),
      next_step: z.string(),
    })
  ),
  async handler({ skill_id, skill_md, allow_rename }, ctx) {
    const res = await ctx.transport.call('updateSkill', {
      params: { id: skill_id },
      body: { skill_md, ...(allow_rename === undefined ? {} : { allow_rename }) },
    });
    switch (res.status) {
      case 200:
        break;
      case 400:
        return fail(`The SKILL.md was rejected: ${apiError(res, 'invalid SKILL.md')}. Fix it and call again.`);
      case 403:
        return fail(forbidden(res, 'Updating the skill'));
      case 404:
        return fail(SKILL_NOT_FOUND);
      case 409:
        return fail(`${apiError(res, 'The update conflicted with another change.')} Re-read with get_skill if needed.`);
      case 429:
        return fail(rateLimitMessage(res));
      default:
        return fail(`Updating the skill failed with HTTP ${res.status}. Try again shortly.`);
    }
    const s = (res.json ?? {}) as {
      id?: unknown;
      name?: unknown;
      url?: unknown;
      updated_at?: unknown;
      dropped_fields?: unknown;
    };
    return ok({
      id: str(s.id),
      name: str(s.name),
      url: str(s.url),
      updated_at: str(s.updated_at),
      dropped_fields: Array.isArray(s.dropped_fields) ? s.dropped_fields.filter(f => typeof f === 'string') : [],
      next_step: NEXT_STEP,
    });
  },
});
