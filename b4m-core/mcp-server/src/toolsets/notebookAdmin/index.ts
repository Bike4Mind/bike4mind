import { ApiKeyScope } from '@bike4mind/common';
import { z } from 'zod';
import { objectIdSchema } from '../../ids';
import { envelope, fail, ok, UNTRUSTED_NOTE } from '../../results';
import { defineTool } from '../../tool';
import type { TransportResponse } from '../../transport/types';
import { httpFailure, str } from '../http';
import { NOTEBOOK_NOT_FOUND } from '../notebooks/turns';
import { deleteNotebook } from './deleteNotebook';
import { getNotebook } from './getNotebook';

const SCOPE = ApiKeyScope.WRITE_NOTEBOOKS;
const name = z.string().trim().min(1).max(200);

const notebookSchema = z.object({ id: z.string(), untrusted_name: z.string() });

// SessionResponseSchema in @bike4mind/common (schemas/session.ts).
const notebook = (res: TransportResponse) => {
  const s = (res.json ?? {}) as Record<string, unknown>;
  return ok({ id: str(s.id) || str(s._id), untrusted_name: str(s.name) });
};

export const createNotebook = defineTool({
  name: 'create_notebook',
  title: 'Create a notebook',
  description:
    'Creates an empty notebook you own, optionally in a project you can edit. Prompt in it with send_chat_message. ' +
    UNTRUSTED_NOTE,
  toolset: 'notebook_admin',
  scope: SCOPE,
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  inputSchema: {
    name,
    project_id: objectIdSchema.optional().describe('Add it to this project.'),
    organization_id: objectIdSchema
      .optional()
      .describe('Create it in an organization you belong to; cannot be changed later.'),
  },
  outputSchema: envelope(notebookSchema),
  async handler({ name, project_id, organization_id }, ctx) {
    const res = await ctx.transport.call('createSession', {
      body: {
        name,
        ...(project_id ? { projectId: project_id } : {}),
        ...(organization_id ? { organizationId: organization_id } : {}),
      },
    });
    if (res.status === 404) return fail('No project with that id that you can edit.');
    if (res.status !== 200 && res.status !== 201) return fail(httpFailure(res, 'Creating the notebook', SCOPE));
    return notebook(res);
  },
});

export const renameNotebook = defineTool({
  name: 'rename_notebook',
  title: 'Rename a notebook',
  description: `Renames a notebook you can edit. ${UNTRUSTED_NOTE}`,
  toolset: 'notebook_admin',
  scope: SCOPE,
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  inputSchema: { notebook_id: objectIdSchema.describe('Notebook id from search_notebooks.'), name },
  outputSchema: envelope(notebookSchema),
  async handler({ notebook_id, name }, ctx) {
    const res = await ctx.transport.call('updateSession', { params: { id: notebook_id }, body: { name } });
    if (res.status === 404) return fail(NOTEBOOK_NOT_FOUND);
    if (res.status !== 200) return fail(httpFailure(res, 'Renaming the notebook', SCOPE));
    return notebook(res);
  },
});

export const cloneNotebook = defineTool({
  name: 'clone_notebook',
  title: 'Clone a notebook',
  description:
    'Copies a notebook you can read, with its turns and attached files, into a new notebook you own. The source ' +
    `is unchanged. ${UNTRUSTED_NOTE}`,
  toolset: 'notebook_admin',
  scope: SCOPE,
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  inputSchema: { notebook_id: objectIdSchema.describe('Notebook id from search_notebooks.') },
  outputSchema: envelope(notebookSchema),
  async handler({ notebook_id }, ctx) {
    const res = await ctx.transport.call('cloneSession', { params: { id: notebook_id } });
    if (res.status === 404) return fail(NOTEBOOK_NOT_FOUND);
    if (res.status !== 200 && res.status !== 201) return fail(httpFailure(res, 'Cloning the notebook', SCOPE));
    return notebook(res);
  },
});

export const notebookAdminTools = [getNotebook, createNotebook, renameNotebook, cloneNotebook, deleteNotebook];
