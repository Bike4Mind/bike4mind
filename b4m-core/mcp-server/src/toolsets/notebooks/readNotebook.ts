import { z } from 'zod';
import { objectIdSchema } from '../../ids';
import { unexpectedStatus } from '../../rateLimit';
import { CURSOR_HINT, envelope, fail, ok, paginationInput, UNTRUSTED_NOTE } from '../../results';
import { defineTool } from '../../tool';
import {
  DEFAULT_REPLY_CHARS,
  MAX_REPLY_CHARS,
  NOTEBOOK_NOT_FOUND,
  NOTEBOOKS_FORBIDDEN,
  toTurn,
  turnSchema,
  type UpstreamQuest,
} from './turns';

export const readNotebook = defineTool({
  name: 'read_notebook',
  title: 'Read a notebook',
  description:
    'Reads the turns of a notebook (prompt, reply, status, time, credits), newest first. Prompts and replies ' +
    `longer than max_reply_chars are cut and marked prompt_truncated or reply_truncated. Pass next_cursor to read older turns. ${UNTRUSTED_NOTE}`,
  toolset: 'notebooks',
  scope: 'notebooks:read',
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  inputSchema: {
    notebook_id: objectIdSchema.describe('Notebook id from search_notebooks.'),
    max_reply_chars: z
      .number()
      .int()
      .min(100)
      .max(MAX_REPLY_CHARS)
      .default(DEFAULT_REPLY_CHARS)
      .describe('Most characters kept of each prompt and each reply.'),
    ...paginationInput,
  },
  outputSchema: envelope(z.object({ turns: z.array(turnSchema), next_cursor: z.string().nullable() })),
  async handler({ notebook_id, max_reply_chars, limit, cursor }, ctx) {
    const res = await ctx.transport.call('listSessionQuests', {
      params: { id: notebook_id },
      query: { limit, cursor, order: 'desc' },
    });
    if (res.status === 404) return fail(NOTEBOOK_NOT_FOUND);
    if (res.status === 422) return fail(CURSOR_HINT);
    if (res.status === 403) return fail(NOTEBOOKS_FORBIDDEN);
    if (res.status !== 200) return fail(unexpectedStatus(res, 'Reading the notebook'));
    const body = (res.json ?? {}) as { data?: UpstreamQuest[]; next_cursor?: unknown };
    return ok({
      turns: (body.data ?? []).map(q => toTurn(q, max_reply_chars)),
      next_cursor: typeof body.next_cursor === 'string' ? body.next_cursor : null,
    });
  },
});
