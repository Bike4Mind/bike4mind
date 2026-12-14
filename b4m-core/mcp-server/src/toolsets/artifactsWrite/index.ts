import { ApiKeyScope, ArtifactTypeSchema } from '@bike4mind/common';
import { z } from 'zod';
import { objectIdSchema } from '../../ids';
import { envelope, fail, ok, UNTRUSTED_NOTE } from '../../results';
import { defineTool } from '../../tool';
import type { TransportResponse } from '../../transport/types';
import { httpFailure } from '../http';
import { artifactSchema, toArtifact, type UpstreamArtifact } from '../notebooks/artifacts';

const NOT_FOUND = 'No artifact of yours with that id. Call list_artifacts for ids.';
const SCOPE = ApiKeyScope.WRITE_NOTEBOOKS;

// The limits of CreateArtifactRequestSchema in @bike4mind/common (schemas/artifactPublic.ts).
const title = z.string().trim().min(1).max(255);
const description = z.string().max(1000);
const tags = z.array(z.string().min(1).max(50)).max(20);
// The route's JSON body limit is 1 MB (Next.js default); this leaves room for the other fields. Multi-byte text can
// still pass this and exceed it, which the route answers 413 (see httpFailure).
const CONTENT_MAX_CHARS = 1_000_000;
const content = z.string().min(1).max(CONTENT_MAX_CHARS);

const artifact = (res: TransportResponse) => ok(toArtifact((res.json ?? {}) as UpstreamArtifact));

export const createArtifact = defineTool({
  name: 'create_artifact',
  title: 'Create an artifact',
  description:
    'Creates an artifact you own at version 1, optionally in a notebook or project you can edit. It starts ' +
    `private; publishing is separate. ${UNTRUSTED_NOTE}`,
  toolset: 'artifacts_write',
  scope: SCOPE,
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  inputSchema: {
    type: ArtifactTypeSchema,
    title,
    content: content.describe('The whole artifact source, e.g. the HTML, Mermaid or code. At most about 1 MB.'),
    description: description.optional(),
    notebook_id: objectIdSchema.optional().describe('Attach it to this notebook.'),
    project_id: objectIdSchema.optional().describe('Attach it to this project.'),
    tags: tags.optional(),
  },
  outputSchema: envelope(artifactSchema),
  async handler({ notebook_id, ...rest }, ctx) {
    const res = await ctx.transport.call('createArtifact', {
      body: { ...rest, ...(notebook_id ? { session_id: notebook_id } : {}) },
    });
    if (res.status === 404) return fail('No notebook or project with that id that you can edit.');
    if (res.status !== 201 && res.status !== 200) return fail(httpFailure(res, 'Creating the artifact', SCOPE));
    return artifact(res);
  },
});

export const updateArtifact = defineTool({
  name: 'update_artifact',
  title: 'Update an artifact',
  description:
    'Changes an artifact you own. New content becomes a new version (the old one stays readable with ' +
    'get_artifact); title, description and tags change in place. Send only what changes. A published page keeps ' +
    `showing its published version until it is republished. ${UNTRUSTED_NOTE}`,
  toolset: 'artifacts_write',
  scope: SCOPE,
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  inputSchema: {
    artifact_id: objectIdSchema.describe('An artifact id from list_artifacts.'),
    title: title.optional(),
    description: description.optional(),
    content: content.optional().describe('The whole new source; replaces the current version. At most about 1 MB.'),
    tags: tags.optional().describe('Replaces the tag list.'),
  },
  outputSchema: envelope(artifactSchema),
  async handler({ artifact_id, ...patch }, ctx) {
    if (Object.values(patch).every(v => v === undefined))
      return fail('Nothing to change: pass title, description, content or tags.');
    const res = await ctx.transport.call('updateArtifact', { params: { id: artifact_id }, body: patch });
    if (res.status === 404) return fail(NOT_FOUND);
    if (res.status !== 200) return fail(httpFailure(res, 'Updating the artifact', SCOPE));
    return artifact(res);
  },
});

export const artifactWriteTools = [createArtifact, updateArtifact];
