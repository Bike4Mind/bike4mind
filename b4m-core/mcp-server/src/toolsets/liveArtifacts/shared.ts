import { createHash } from 'node:crypto';
import { ApiKeyScope, type PublishedPageDetail } from '@bike4mind/common';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import type { ToolContext } from '../../context';
import { liveArtifactRefSchema, parseLiveArtifactRef } from '../../ids';
import { fail, needsConfirmation } from '../../results';
import type { TransportResponse } from '../../transport/types';

export const PUBLISH_SCOPE = ApiKeyScope.ARTIFACTS_PUBLISH;

export const pageInput = liveArtifactRefSchema.describe('The page: its /p/ URL or public id.');

export const pageResultSchema = z.object({
  public_id: z.string(),
  url: z.string(),
  visibility: z.string(),
  access_gate: z.object({ kind: z.string() }).nullable().optional(),
});

/** A failed step, already shaped as the tool's answer. Thrown inside a handler, returned by `runStep`. */
export class StepError extends Error {
  constructor(readonly result: CallToolResult) {
    super('step failed');
  }
}

/** Runs `body`; a StepError becomes its result, anything else propagates to the registrar's catch. */
export async function runStep(body: () => Promise<CallToolResult>): Promise<CallToolResult> {
  try {
    return await body();
  } catch (error) {
    if (error instanceof StepError) return error.result;
    throw error;
  }
}

export const sha256Hex = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');

// The fix a model can act on, per errorCode the publish routes return.
const FIXES: Record<string, string> = {
  gate_requires_enforcing_surface:
    'An access gate is enforced only on a public page or through a share link: set visibility to public, create a ' +
    'share link with manage_live_artifact_share_link, or clear the gate (access_gate: null).',
  embed_requires_open_public: 'Embed origins need visibility public and no access gate.',
  public_sharing_blocked: "The page owner's organization blocks public links. Choose a narrower visibility.",
  external_sharing_blocked:
    "The page owner's organization allows sharing only with its members. Choose organization or private.",
  file_source_scope_required: 'A file_id source needs a key with files:read. Send the content inline instead.',
  account_trust_required: 'This account may not publish yet; the owner can check their account in Bike4Mind.',
  account_suspended: 'The account is suspended and cannot publish.',
  base_version_mismatch: 'The page changed since it was read. Run the call again to rebuild from the current version.',
  keep_mismatch: 'A kept file changed since it was read. Run the call again to rebuild from the current version.',
  storage_limit_exceeded: 'The storage quota is used up. Unpublish or shrink other pages first.',
  billing_organization_unavailable: "The key's billing organization no longer exists. Mint a new key.",
  file_source_not_ready: 'A file_id is still being scanned. Retry in a minute.',
  file_source_blocked: 'A file_id was blocked by moderation and cannot be published.',
  file_source_not_found: 'A file_id does not exist or is not readable by this key.',
};

interface ErrorBody {
  error?: unknown;
  errorCode?: unknown;
  violations?: { type?: unknown; message?: unknown; file?: unknown; line?: unknown }[];
  required_scopes?: unknown;
}

/** One line per thing the route rejected, with the fix for a known errorCode. */
export function describeFailure(res: TransportResponse, action: string): string {
  const body = (res.json ?? {}) as ErrorBody;
  const code = typeof body.errorCode === 'string' ? body.errorCode : undefined;
  const reason = typeof body.error === 'string' && body.error ? body.error : undefined;
  const lines: string[] = [];
  switch (res.status) {
    case 404:
      lines.push(`${action} failed: no such page of yours (a page you do not own also reads as not found).`);
      if (reason) lines.push(reason);
      break;
    case 409:
      lines.push(`${action} failed: ${reason ?? 'the page changed since you read it.'}`);
      if (!code) lines.push('Read the page again and retry.');
      break;
    case 429:
      lines.push(
        `${action} was rate limited.${res.headers['retry-after'] ? ` Retry in ${res.headers['retry-after']} seconds.` : ' Retry shortly.'}`
      );
      break;
    case 403:
      lines.push(`${action} was refused: ${reason ?? 'forbidden'}.`);
      if (Array.isArray(body.required_scopes) && !code)
        lines.push(`The key needs: ${body.required_scopes.join(', ')}.`);
      break;
    default:
      lines.push(
        res.status >= 500
          ? `${action} failed with HTTP ${res.status}. Try again shortly.`
          : `${action} was rejected (HTTP ${res.status})${reason ? `: ${reason}` : '.'}`
      );
  }
  for (const v of body.violations ?? []) {
    const where = typeof v.file === 'string' ? `${v.file}${typeof v.line === 'number' ? `:${v.line}` : ''}: ` : '';
    lines.push(`- ${where}${String(v.message ?? v.type ?? 'rejected')}`);
  }
  if (code && FIXES[code]) lines.push(FIXES[code]);
  return lines.join('\n');
}

/**
 * A 202 is the publish services' needs_confirmation: nothing changed yet, and the action waits for its owner at
 * confirm_url. Only `job` and `confirm_url` go back, since each tool's `result` schema describes a finished action.
 * Returns null for any other status.
 */
export function confirmationResult(res: TransportResponse): CallToolResult | null {
  if (res.status !== 202) return null;
  const body = (res.json ?? {}) as { confirmation_id?: unknown; confirm_url?: unknown };
  if (typeof body.confirmation_id !== 'string' || typeof body.confirm_url !== 'string') {
    return fail('The server asked for confirmation but sent no confirmation id. Try again.');
  }
  return needsConfirmation(`confirmation:${body.confirmation_id}`, body.confirm_url);
}

/** 2xx passes through; 202 throws the confirmation job; anything else throws the described failure. */
export function expectOk(res: TransportResponse, action: string): TransportResponse {
  const confirm = confirmationResult(res);
  if (confirm) throw new StepError(confirm);
  if (res.status < 200 || res.status >= 300) throw new StepError(fail(describeFailure(res, action)));
  return res;
}

const BUNDLE_SCAN_PAGES = 5;

/** The page's public id. A `/p/u|pj|o/` URL is looked up among the caller's pages by tier, scope and slug. */
export async function resolvePublicId(ctx: ToolContext, page: string): Promise<string> {
  const ref = parseLiveArtifactRef(page);
  if (!ref) throw new StepError(fail('page is not a /p/ URL or public id.'));
  if (ref.kind === 'publicId') return ref.value;
  let cursor: string | undefined;
  for (let i = 0; i < BUNDLE_SCAN_PAGES; i++) {
    const res = expectOk(
      await ctx.transport.call('listPublishedPages', { query: { limit: 100, cursor } }),
      'Finding the page'
    );
    const body = (res.json ?? {}) as { data?: { public_id: string; tier: string; scope_id: string; slug: string }[] };
    const hit = (body.data ?? []).find(p => p.tier === ref.tier && p.scope_id === ref.scopeId && p.slug === ref.slug);
    if (hit) return hit.public_id;
    cursor = (res.json as { next_cursor?: string | null }).next_cursor ?? undefined;
    if (!cursor) break;
  }
  throw new StepError(fail('No page of yours has that URL. Pass its public id instead.'));
}

export async function getDetail(ctx: ToolContext, publicId: string): Promise<PublishedPageDetail> {
  const res = expectOk(
    await ctx.transport.call('getPublishedPage', { params: { public_id: publicId } }),
    'Reading the page'
  );
  return res.json as PublishedPageDetail;
}

/** One file of the current version: the route answers 303 to a signed URL, fetched through `ctx.blobs`. */
export async function readFile(ctx: ToolContext, publicId: string, path: string): Promise<Uint8Array> {
  const res = await ctx.transport.call('downloadPublishedPageFile', {
    params: { public_id: publicId },
    query: { path },
  });
  if (res.redirect) {
    const got = await ctx.blobs.get(res.redirect);
    if (got.status !== 200) throw new StepError(fail(`Downloading ${path} failed with HTTP ${got.status}.`));
    return got.bytes;
  }
  throw new StepError(fail(describeFailure(res, `Reading ${path}`)));
}

export const pageResult = (page: {
  public_id: string;
  url: string;
  visibility: string;
  access_gate?: { kind: string } | null;
}) => ({
  public_id: page.public_id,
  url: page.url,
  visibility: page.visibility,
  access_gate: page.access_gate ?? null,
});
