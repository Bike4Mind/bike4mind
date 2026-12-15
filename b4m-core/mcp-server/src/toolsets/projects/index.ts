import { ApiKeyScope, MAX_PROJECT_CREATE_IDS } from '@bike4mind/common';
import { z } from 'zod';
import { objectIdSchema } from '../../ids';
import { CURSOR_HINT, envelope, fail, ok, paginationInput, UNTRUSTED_NOTE } from '../../results';
import { defineTool } from '../../tool';
import type { TransportResponse } from '../../transport/types';
import { httpFailure, nextCursor, str, strings, strOrNull } from '../http';

const NOT_FOUND = 'No project with that id is visible to this key. Call list_projects for ids.';

const projectSchema = z.object({
  id: z.string(),
  untrusted_name: z.string(),
  untrusted_description: z.string(),
  notebook_ids: z.array(z.string()).describe('Notebooks grouped in the project.'),
  file_ids: z.array(z.string()).describe('Files grouped in the project.'),
  created_at: z.string().nullable(),
  updated_at: z.string().nullable(),
});

// ProjectResourceSchema in @bike4mind/common (schemas/projectPublic.ts).
const toProject = (p: Record<string, unknown>): z.infer<typeof projectSchema> => ({
  id: str(p.id),
  untrusted_name: str(p.name),
  untrusted_description: str(p.description),
  notebook_ids: strings(p.session_ids),
  file_ids: strings(p.file_ids),
  created_at: strOrNull(p.created_at),
  updated_at: strOrNull(p.updated_at),
});

const project = (res: TransportResponse) => ok(toProject((res.json ?? {}) as Record<string, unknown>));

const SHARING_NOTE = 'Anyone the project is shared with can read every notebook and file it groups.';

export const listProjects = defineTool({
  name: 'list_projects',
  title: 'List projects',
  description:
    `Lists the projects you own or that are shared with you, each with the notebooks and files it groups. ${SHARING_NOTE} ` +
    `Paginated. ${UNTRUSTED_NOTE}`,
  toolset: 'projects',
  scope: ApiKeyScope.READ_PROJECTS,
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  inputSchema: { ...paginationInput },
  outputSchema: envelope(z.object({ projects: z.array(projectSchema), next_cursor: z.string().nullable() })),
  async handler({ limit, cursor }, ctx) {
    const res = await ctx.transport.call('listProjects', { query: { limit, cursor } });
    if (res.status === 422) return fail(CURSOR_HINT);
    if (res.status !== 200) return fail(httpFailure(res, 'Listing projects', ApiKeyScope.READ_PROJECTS));
    const body = (res.json ?? {}) as { data?: Record<string, unknown>[]; next_cursor?: unknown };
    return ok({ projects: (body.data ?? []).map(toProject), next_cursor: nextCursor(body) });
  },
});

export const getProject = defineTool({
  name: 'get_project',
  title: 'Get a project',
  description: `Returns one project you can read, with the notebooks and files it groups. ${UNTRUSTED_NOTE}`,
  toolset: 'projects',
  scope: ApiKeyScope.READ_PROJECTS,
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  inputSchema: { project_id: objectIdSchema.describe('A project id from list_projects.') },
  outputSchema: envelope(projectSchema),
  async handler({ project_id }, ctx) {
    const res = await ctx.transport.call('getProject', { params: { id: project_id } });
    if (res.status === 404) return fail(NOT_FOUND);
    if (res.status !== 200) return fail(httpFailure(res, 'Reading the project', ApiKeyScope.READ_PROJECTS));
    return project(res);
  },
});

export const createProject = defineTool({
  name: 'create_project',
  title: 'Create a project',
  description:
    'Creates a project you own, optionally grouping notebooks and files you can read. ' +
    `${SHARING_NOTE} Sharing it later shares them too. Names are unique among your projects. ${UNTRUSTED_NOTE}`,
  toolset: 'projects',
  scope: ApiKeyScope.WRITE_PROJECTS,
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  inputSchema: {
    name: z.string().trim().min(1).max(200),
    description: z.string().trim().min(1).max(2000),
    notebook_ids: z.array(objectIdSchema).max(MAX_PROJECT_CREATE_IDS).optional(),
    file_ids: z.array(objectIdSchema).max(MAX_PROJECT_CREATE_IDS).optional(),
    organization_id: objectIdSchema
      .optional()
      .describe('Create it in an organization you belong to; cannot be changed later.'),
  },
  outputSchema: envelope(projectSchema),
  async handler({ name, description, notebook_ids, file_ids, organization_id }, ctx) {
    const res = await ctx.transport.call('createProject', {
      body: {
        name,
        description,
        ...(notebook_ids ? { session_ids: notebook_ids } : {}),
        ...(file_ids ? { file_ids } : {}),
        ...(organization_id ? { organization_id } : {}),
      },
    });
    if (res.status !== 201 && res.status !== 200)
      return fail(httpFailure(res, 'Creating the project', ApiKeyScope.WRITE_PROJECTS));
    return project(res);
  },
});

export const projectTools = [listProjects, getProject, createProject];
