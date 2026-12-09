import {
  CommentPolicySchema,
  PUBLISH_LIMITS,
  PublishTagsSchema,
  VisibilitySchema,
  type PublishedPageDetail,
  type PublishedPageResource,
} from '@bike4mind/common';
import { z } from 'zod';
import type { ToolContext } from '../../context';
import { objectIdSchema } from '../../ids';
import { fail } from '../../results';
import { expectOk, StepError, transferError } from './shared';

/** Page settings a publish or a staged upload may set. On a republish every omitted one keeps its current value. */
export const settingsInput = {
  title: z.string().min(1).max(200).optional().describe('Required on a first publish.'),
  slug: z
    .string()
    .optional()
    .describe('First publish only: the page address, 3-64 lowercase kebab-case. Omitted: made from the title.'),
  tier: z.enum(['user', 'project', 'organization']).optional().describe('First publish only. Default `user`.'),
  scope_id: z
    .string()
    .min(1)
    .optional()
    .describe('First publish only: the project or organization id. Default: you, for a `user` page.'),
  description: z.string().max(1000).optional(),
  tags: PublishTagsSchema.optional(),
  visibility: VisibilitySchema.optional().describe('Default `private` on a first publish.'),
  comment_policy: CommentPolicySchema.optional(),
};

export interface Settings {
  title?: string;
  slug?: string;
  tier?: 'user' | 'project' | 'organization';
  scope_id?: string;
  description?: string;
  tags?: string[];
  visibility?: z.infer<typeof VisibilitySchema>;
  comment_policy?: z.infer<typeof CommentPolicySchema>;
}

/** One bundle file: inline bytes, or a stored file the server copies in. */
export type BundleFile = { path: string; bytes: Uint8Array; mimeType: string } | { path: string; fileId: string };

export const fileIdSchema = objectIdSchema;

const MIME: Record<string, string> = {
  html: 'text/html',
  htm: 'text/html',
  css: 'text/css',
  js: 'text/javascript',
  mjs: 'text/javascript',
  json: 'application/json',
  svg: 'image/svg+xml',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  ico: 'image/x-icon',
  txt: 'text/plain',
  md: 'text/markdown',
  csv: 'text/csv',
  xml: 'application/xml',
  woff: 'font/woff',
  woff2: 'font/woff2',
  wasm: 'application/wasm',
  pdf: 'application/pdf',
};

export const mimeFor = (path: string): string =>
  MIME[path.split('.').pop()?.toLowerCase() ?? ''] ?? 'application/octet-stream';

const slugify = (title: string) =>
  title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64)
    .replace(/-+$/, '');

async function callerId(ctx: ToolContext): Promise<string> {
  const res = await ctx.transport.call('getMe');
  const id = (res.json as { id?: unknown } | undefined)?.id;
  if (res.status !== 200 || typeof id !== 'string') {
    throw new StepError(fail('Could not read your user id (the key may lack me:read). Pass scope_id.'));
  }
  return id;
}

/**
 * The upload body's page fields. A first publish defaults to tier `user`, the caller's scope and `private`; the
 * upload body marks it create-only (see `uploadBody`). A republish resends every current setting the call does not
 * change, and refuses a different tier, scope or slug, which would publish a second page instead. Embed origins are
 * never sent: omitted, finalize keeps the stored list, while resending it fails on a gated or non-public page.
 */
export async function pageFields(
  ctx: ToolContext,
  detail: PublishedPageDetail | null,
  s: Settings
): Promise<Record<string, unknown>> {
  if (detail) {
    const moved = (['tier', 'scope_id', 'slug'] as const).filter(k => s[k] !== undefined && s[k] !== detail[k]);
    if (moved.length) {
      throw new StepError(fail(`${moved.join(', ')} cannot change on a republish. Publish a new page instead.`));
    }
    return {
      tier: detail.tier,
      scope_id: detail.scope_id,
      slug: detail.slug,
      title: s.title ?? detail.title,
      ...((s.description ?? detail.description) != null ? { description: s.description ?? detail.description } : {}),
      visibility: s.visibility ?? detail.visibility,
      tags: s.tags ?? detail.tags,
      comment_policy: s.comment_policy ?? detail.comment_policy,
    };
  }
  if (!s.title) throw new StepError(fail('title is required on a first publish.'));
  const tier = s.tier ?? 'user';
  if (tier !== 'user' && !s.scope_id) throw new StepError(fail(`scope_id is required for a ${tier} page.`));
  const slug = s.slug ?? slugify(s.title);
  if (slug.length < 3) throw new StepError(fail('Could not make a slug from the title. Pass slug.'));
  const scopeId = s.scope_id ?? (await callerId(ctx));
  return {
    tier,
    scope_id: scopeId,
    slug,
    title: s.title,
    ...(s.description !== undefined ? { description: s.description } : {}),
    visibility: s.visibility ?? 'private',
    ...(s.tags ? { tags: s.tags } : {}),
    ...(s.comment_policy ? { comment_policy: s.comment_policy } : {}),
  };
}

/**
 * The full upload body. On a republish every current file not in `files` goes in `keep` with its SHA-256, and
 * `base_sha256_index` pins the version it was built on, so a concurrent change answers 409 instead of being lost.
 * A first publish is `create_only`: the server refuses an address any live page has, whoever owns it, where the
 * upload route would otherwise replace that page in place.
 */
export function uploadBody(
  fields: Record<string, unknown>,
  detail: PublishedPageDetail | null,
  files: readonly ({ path: string; size: number; mime_type: string } | { path: string; file_id: string })[]
): Record<string, unknown> {
  const sent = new Set(files.map(f => f.path));
  const keep = (detail?.files ?? []).filter(f => !sent.has(f.path)).map(f => ({ path: f.path, sha256: f.sha256 }));
  if (detail && !detail.sha256_index) {
    throw new StepError(fail('The page has no current version to build on. Republish every file with files.'));
  }
  if (files.length + keep.length > PUBLISH_LIMITS.maxFiles) {
    throw new StepError(fail(`A page holds at most ${PUBLISH_LIMITS.maxFiles} files.`));
  }
  return {
    ...fields,
    files,
    ...(keep.length ? { keep } : {}),
    ...(detail ? { base_sha256_index: detail.sha256_index } : { create_only: true }),
  };
}

export interface Draft {
  draft_id: string;
  upload_urls: { path: string; url: string; expires_at: string; headers?: Record<string, string> }[];
}

/** Step 1: create the draft. Every upload URL is host-checked before anything is sent to it or handed out. */
export async function createDraft(ctx: ToolContext, body: Record<string, unknown>): Promise<Draft> {
  const res = expectOk(await ctx.transport.call('createPublishedPageUpload', { body }), 'Starting the upload');
  const draft = res.json as Draft;
  for (const u of draft.upload_urls) {
    try {
      u.url = await ctx.blobs.resolve(u.url);
    } catch (error) {
      throw new StepError(fail(`Upload URL for ${u.path} refused: ${(error as Error).message}`));
    }
  }
  return draft;
}

/** Step 2: PUT each inline file to its upload URL. */
export async function putFiles(ctx: ToolContext, draft: Draft, files: readonly BundleFile[]): Promise<void> {
  const inline = new Map(
    files.filter(f => 'bytes' in f).map(f => [f.path, f as Extract<BundleFile, { bytes: unknown }>])
  );
  for (const u of draft.upload_urls) {
    const file = inline.get(u.path);
    if (!file) throw new StepError(fail(`The server asked for ${u.path}, which this call did not send.`));
    let res;
    try {
      res = await ctx.blobs.put(
        u.url,
        { headers: { ...u.headers, 'Content-Type': file.mimeType }, body: file.bytes },
        ctx.signal
      );
    } catch (error) {
      throw transferError(error, `Uploading ${u.path}`);
    }
    if (res.status < 200 || res.status >= 300) {
      throw new StepError(fail(`Uploading ${u.path} failed with HTTP ${res.status}. Run the call again.`));
    }
  }
}

/** Step 3: promote the draft. A 202 (above the key's ceiling) throws the confirmation job. */
export async function finalizeDraft(ctx: ToolContext, draftId: string): Promise<PublishedPageResource> {
  const res = expectOk(
    await ctx.transport.call('finalizePublishedPage', { params: { draft_id: draftId }, body: {} }),
    'Finalizing the upload'
  );
  return res.json as PublishedPageResource;
}

export const uploadEntry = (f: BundleFile) =>
  'bytes' in f
    ? { path: f.path, size: f.bytes.byteLength, mime_type: f.mimeType }
    : { path: f.path, file_id: f.fileId };
