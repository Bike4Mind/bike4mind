import { ApiKeyScope } from '@bike4mind/common';
import { z } from 'zod';
import { objectIdSchema } from '../../ids';
import { envelope, fail, ok } from '../../results';
import { defineTool } from '../../tool';
import { httpFailure } from '../http';
import { confirmationResult } from '../liveArtifacts/shared';
import { NOTEBOOK_NOT_FOUND } from '../notebooks/turns';

export const deleteNotebook = defineTool({
  name: 'delete_notebook',
  title: 'Delete a notebook',
  description:
    'Deletes a notebook you own, with the files you uploaded to it; it cannot be undone. With an MCP key it ' +
    'returns needs_confirmation and nothing is deleted until the owner approves at confirm_url. Show it to ' +
    'them, then wait_for_job. A connector cannot delete notebooks.',
  toolset: 'notebook_admin',
  scope: ApiKeyScope.WRITE_NOTEBOOKS,
  annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  inputSchema: { notebook_id: objectIdSchema.describe('Notebook id from search_notebooks.') },
  outputSchema: envelope(z.object({ notebook_id: z.string(), deleted: z.boolean() })),
  async handler({ notebook_id }, ctx) {
    const res = await ctx.transport.call('deleteSession', { params: { id: notebook_id } });
    const confirm = confirmationResult(res);
    if (confirm) return confirm;
    if (res.status === 404) return fail(NOTEBOOK_NOT_FOUND);
    if (res.status === 409) return fail('A file in the notebook changed mid-delete; nothing was deleted. Try again.');
    if (res.status !== 200) return fail(httpFailure(res, 'Deleting the notebook', ApiKeyScope.WRITE_NOTEBOOKS));
    return ok({ notebook_id, deleted: true });
  },
});
