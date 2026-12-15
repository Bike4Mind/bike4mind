import { ApiKeyScope } from '@bike4mind/common';
import { z } from 'zod';
import { objectIdSchema } from '../../ids';
import { envelope, fail, ok, UNTRUSTED_NOTE } from '../../results';
import { defineTool } from '../../tool';
import { httpFailure, str, strings, strOrNull } from '../http';
import { NOTEBOOK_NOT_FOUND } from '../notebooks/turns';

// The route admits notebooks:read or notebooks:write; read is the narrower one and every MCP key may hold it.
const SCOPE = ApiKeyScope.READ_NOTEBOOKS;

const notebookSchema = z.object({
  id: z.string(),
  untrusted_name: z.string(),
  owner_id: z.string().describe('User id of the owner; a notebook shared with you has someone else here.'),
  organization_id: z.string().nullable(),
  file_ids: z.array(z.string()).describe('Library files attached as knowledge; read them with the files toolset.'),
  artifact_ids: z.array(z.string()),
  untrusted_tags: z.array(z.string()),
  last_used_model: z.string().nullable(),
  temporary: z.boolean().describe('A temporary chat rather than an ordinary notebook.'),
  created_at: z.string().nullable(),
  last_activity_at: z.string().nullable().describe('Last chat activity.'),
  updated_at: z.string().nullable().describe('Last change of any kind, including a rename.'),
});

// SessionResponseSchema in @bike4mind/common (schemas/session.ts); dates arrive as ISO strings.
const toNotebook = (s: Record<string, unknown>): z.infer<typeof notebookSchema> => ({
  id: str(s.id) || str(s._id),
  untrusted_name: str(s.name),
  owner_id: str(s.userId),
  organization_id: strOrNull(s.organizationId),
  file_ids: strings(s.knowledgeIds),
  artifact_ids: strings(s.artifactIds),
  untrusted_tags: Array.isArray(s.tags)
    ? s.tags.map(t => str((t as { name?: unknown } | null)?.name)).filter(Boolean)
    : [],
  last_used_model: strOrNull(s.lastUsedModel),
  temporary: s.retentionMode === 'temporary',
  created_at: strOrNull(s.firstCreated),
  last_activity_at: strOrNull(s.lastUpdated),
  updated_at: strOrNull(s.updatedAt),
});

export const getNotebook = defineTool({
  name: 'get_notebook',
  title: 'Get a notebook',
  description:
    "Returns one notebook's details: name, owner, attached file and artifact ids, tags, last model and times. " +
    `Read its turns with read_notebook. ${UNTRUSTED_NOTE}`,
  toolset: 'notebook_admin',
  scope: SCOPE,
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  inputSchema: { notebook_id: objectIdSchema.describe('Notebook id from search_notebooks.') },
  outputSchema: envelope(notebookSchema),
  async handler({ notebook_id }, ctx) {
    const res = await ctx.transport.call('getSessionById', { params: { id: notebook_id } });
    if (res.status === 404) return fail(NOTEBOOK_NOT_FOUND);
    if (res.status !== 200) return fail(httpFailure(res, 'Reading the notebook', SCOPE));
    return ok(toNotebook((res.json ?? {}) as Record<string, unknown>));
  },
});
