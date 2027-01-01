import { z } from 'zod';
import { objectIdSchema } from '../../ids';
import { unexpectedStatus } from '../../rateLimit';
import { CURSOR_HINT, envelope, fail, ok, paginationInput, UNTRUSTED_NOTE } from '../../results';
import { defineTool } from '../../tool';
import { forbidden, SKILLS_SCOPE, str, strOrNull } from './shared';

const skillSchema = z.object({
  id: z.string(),
  name: z.string(),
  untrusted_description: z.string(),
  scope: z.string().describe('user, organization or system.'),
  organization_id: z.string().nullable(),
  url: z.string().describe('The skill in the Bike4Mind app.'),
  updated_at: z.string(),
});

interface UpstreamSkill {
  id?: unknown;
  name?: unknown;
  description?: unknown;
  scope?: unknown;
  organization_id?: unknown;
  url?: unknown;
  updated_at?: unknown;
}

export const listSkills = defineTool({
  name: 'list_skills',
  title: 'List skills',
  description:
    'Lists the skills you own, most recently edited first, without their content. With organization_id, lists ' +
    'the skills of an organization you own or manage. Use an id with get_skill, update_skill or ' +
    `submit_skill_version. Paginated. ${UNTRUSTED_NOTE}`,
  toolset: 'skills',
  scope: SKILLS_SCOPE,
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  inputSchema: {
    ...paginationInput,
    query: z.string().trim().min(1).max(100).optional().describe('Case-insensitive match on name or description.'),
    organization_id: objectIdSchema.optional().describe("List this organization's skills instead of your own."),
  },
  outputSchema: envelope(z.object({ skills: z.array(skillSchema), next_cursor: z.string().nullable() })),
  async handler({ limit, cursor, query, organization_id }, ctx) {
    const res = await ctx.transport.call('listMySkills', { query: { limit, cursor, q: query, organization_id } });
    if (res.status === 422) return fail(CURSOR_HINT);
    if (res.status === 403) return fail(forbidden(res, 'Listing skills'));
    if (res.status === 404) return fail('That organization does not exist, or you do not own or manage it.');
    if (res.status !== 200) return fail(unexpectedStatus(res, 'Listing skills'));
    const body = (res.json ?? {}) as { data?: UpstreamSkill[]; next_cursor?: unknown };
    const skills = (body.data ?? []).map(s => ({
      id: str(s.id),
      name: str(s.name),
      untrusted_description: str(s.description),
      scope: str(s.scope),
      organization_id: strOrNull(s.organization_id),
      url: str(s.url),
      updated_at: str(s.updated_at),
    }));
    return ok({ skills, next_cursor: typeof body.next_cursor === 'string' ? body.next_cursor : null });
  },
});
