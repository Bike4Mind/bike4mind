import { PublishAccessGateRequestSchema, type PublishedPageDetail } from '@bike4mind/common';
import { z } from 'zod';
import { MCP_INLINE_CONTENT_MAX_BYTES, type ToolContext } from '../../context';
import { objectIdSchema, uuidSchema } from '../../ids';
import { envelope, fail, ok } from '../../results';
import { defineTool } from '../../tool';
import {
  createDraft,
  finalizeDraft,
  mimeFor,
  pageFields,
  putFiles,
  settingsInput,
  uploadBody,
  uploadEntry,
  type BundleFile,
  type Settings,
} from './draft';
import {
  expectOk,
  getDetail,
  pageInput,
  pageResult,
  PUBLISH_SCOPE,
  readFile,
  resolvePublicId,
  runStep,
  sha256Hex,
  StepError,
} from './shared';

const fileInput = z
  .object({
    path: z.string().min(1).describe('Path in the bundle, e.g. `index.html` or `assets/app.js`.'),
    content: z.string().optional().describe('UTF-8 text.'),
    content_base64: z.string().optional().describe('Binary content, base64.'),
    file_id: objectIdSchema.optional().describe('A stored Bike4Mind file to copy in; needs files:read.'),
    mime_type: z.string().optional().describe('Default: from the extension.'),
  })
  .strict();

const editInput = z
  .object({
    path: z.string().min(1).default('index.html'),
    old_text: z.string().min(1).describe('Must occur exactly once in the file.'),
    new_text: z.string(),
  })
  .strict();

const ACCESS_GATE_FIXES =
  'Set visibility to public, create a share link first with manage_live_artifact_share_link, or leave access_gate out.';

type Args = {
  page?: string;
  files?: z.infer<typeof fileInput>[];
  edits?: z.infer<typeof editInput>[];
  staged_upload_id?: string;
  artifact_id?: string;
  access_gate?: z.infer<typeof PublishAccessGateRequestSchema>;
} & Settings;

function decodeFiles(files: z.infer<typeof fileInput>[]): BundleFile[] {
  let inlineBytes = 0;
  const out = files.map((f): BundleFile => {
    const given = [f.content, f.content_base64, f.file_id].filter(v => v !== undefined).length;
    if (given !== 1) throw new StepError(fail(`${f.path}: pass exactly one of content, content_base64 or file_id.`));
    if (f.file_id) return { path: f.path, fileId: f.file_id };
    const bytes =
      f.content !== undefined
        ? new TextEncoder().encode(f.content)
        : new Uint8Array(Buffer.from(f.content_base64!, 'base64'));
    inlineBytes += bytes.byteLength;
    return { path: f.path, bytes, mimeType: f.mime_type ?? mimeFor(f.path) };
  });
  if (inlineBytes > MCP_INLINE_CONTENT_MAX_BYTES) {
    throw new StepError(
      fail(
        `Inline content is ${inlineBytes} bytes, over the ${MCP_INLINE_CONTENT_MAX_BYTES}-byte limit for one call. ` +
          'Use stage_live_artifact_upload for a large bundle.'
      )
    );
  }
  return out;
}

const countOf = (text: string, needle: string) => text.split(needle).length - 1;

/** Applies the edits in order to the current files; returns only the files that changed. */
async function applyEdits(
  ctx: ToolContext,
  detail: PublishedPageDetail,
  edits: z.infer<typeof editInput>[]
): Promise<BundleFile[]> {
  const texts = new Map<string, string>();
  for (const [i, e] of edits.entries()) {
    const current = detail.files.find(f => f.path === e.path);
    if (!current) throw new StepError(fail(`edits[${i}]: the page has no file ${e.path}.`));
    if (!texts.has(e.path)) {
      try {
        texts.set(
          e.path,
          new TextDecoder('utf-8', { fatal: true }).decode(await readFile(ctx, detail.public_id, e.path))
        );
      } catch (error) {
        if (error instanceof StepError) throw error;
        throw new StepError(fail(`edits[${i}]: ${e.path} is not UTF-8 text. Replace it with files instead.`));
      }
    }
    const text = texts.get(e.path)!;
    const found = countOf(text, e.old_text);
    if (found !== 1) {
      throw new StepError(
        fail(
          `edits[${i}]: old_text occurs ${found} times in ${e.path}; it must occur exactly once. ` +
            (found ? 'Include more surrounding text.' : 'Copy it exactly from the current file.')
        )
      );
    }
    texts.set(
      e.path,
      text.replace(e.old_text, () => e.new_text)
    );
  }
  return [...texts].map(([path, text]) => ({
    path,
    bytes: new TextEncoder().encode(text),
    mimeType: detail.files.find(f => f.path === path)!.mime_type,
  }));
}

/** Refuses a gate the page could not enforce before anything is uploaded (managePublishedPages applies the same rule). */
async function assertGateEnforceable(ctx: ToolContext, args: Args, detail: PublishedPageDetail | null) {
  if (!args.access_gate) return;
  const visibility = args.visibility ?? detail?.visibility ?? 'private';
  if (visibility === 'public') return;
  if (detail) {
    const res = expectOk(
      await ctx.transport.call('listPublishedPageShareLinks', {
        params: { public_id: detail.public_id },
        query: { limit: 1 },
      }),
      'Reading share links'
    );
    if (((res.json as { data?: unknown[] }).data ?? []).length) return;
  }
  throw new StepError(fail(`An access gate needs a public page or a live share link. ${ACCESS_GATE_FIXES}`));
}

/** Reads the page back after finalize and checks the served index.html bytes against what was sent or kept. */
async function verify(ctx: ToolContext, publicId: string, expectedIndex: string | null) {
  const detail = await getDetail(ctx, publicId);
  if (expectedIndex && detail.sha256_index !== expectedIndex) {
    throw new StepError(
      fail(
        `Published, but the page's index.html is ${detail.sha256_index}, not the ${expectedIndex} this call sent. ` +
          'Another publish may have landed; read the page and republish if needed.'
      )
    );
  }
  const served = sha256Hex(await readFile(ctx, publicId, 'index.html'));
  if (served !== detail.sha256_index) {
    throw new StepError(
      fail(`Published, but the served index.html hashes to ${served}, not ${detail.sha256_index}. Republish it.`)
    );
  }
  return detail;
}

/** files and edits: draft, PUT, finalize, then the gate (with the widened visibility) as one PATCH. */
async function publishBundle(ctx: ToolContext, args: Args, detail: PublishedPageDetail | null, files: BundleFile[]) {
  await assertGateEnforceable(ctx, args, detail);
  const settings: Settings = { ...args };
  // A gate goes on with its visibility in one PATCH, so the new content is never served wider than before ungated.
  if (args.access_gate) settings.visibility = detail?.visibility ?? 'private';
  const body = uploadBody(await pageFields(ctx, detail, settings), detail, files.map(uploadEntry));
  const draft = await createDraft(ctx, body);
  await putFiles(ctx, draft, files);
  const page = await finalizeDraft(ctx, draft.draft_id);

  if (args.access_gate) {
    expectOk(
      await ctx.transport.call('updatePublishedPage', {
        params: { public_id: page.public_id },
        body: { access_gate: args.access_gate, visibility: args.visibility ?? detail?.visibility ?? 'private' },
      }),
      'Applying the access gate'
    );
  }

  const index = files.find(f => f.path === 'index.html');
  const expected = index && 'bytes' in index ? sha256Hex(index.bytes) : !index && detail ? detail.sha256_index : null;
  const verified = await verify(ctx, page.public_id, expected);
  const sent = new Set(files.map(f => f.path));
  return ok({
    ...pageResult(verified),
    sha256_index: verified.sha256_index,
    verified: true,
    uploaded: files.map(f => f.path),
    kept: (detail?.files ?? []).filter(f => !sent.has(f.path)).map(f => f.path),
  });
}

async function publishFromArtifact(
  ctx: ToolContext,
  args: Args,
  artifactId: string,
  detail: PublishedPageDetail | null
) {
  let publicId: string;
  if (detail) {
    if (detail.source.artifact_id !== artifactId) {
      throw new StepError(fail('That page was not published from this artifact. Leave page out to publish it anew.'));
    }
    expectOk(
      await ctx.transport.call('republishArtifact', { params: { id: artifactId } }),
      'Republishing the artifact'
    );
    publicId = detail.public_id;
  } else {
    const res = await ctx.transport.call('publishArtifact', {
      params: { id: artifactId },
      body: {
        ...(args.slug ? { slug: args.slug } : {}),
        visibility: args.visibility ?? 'private',
        ...(args.access_gate ? { access_gate: args.access_gate } : {}),
      },
    });
    if (res.status === 409) {
      throw new StepError(
        fail('The artifact may already have a page: pass that page as page to republish it, or choose another slug.')
      );
    }
    publicId = (expectOk(res, 'Publishing the artifact').json as { public_id: string }).public_id;
  }

  const patch = {
    ...(args.title !== undefined ? { title: args.title } : {}),
    ...(args.description !== undefined ? { description: args.description } : {}),
    ...(args.tags !== undefined ? { tags: args.tags } : {}),
    ...(args.comment_policy !== undefined ? { comment_policy: args.comment_policy } : {}),
    ...(detail && args.visibility !== undefined ? { visibility: args.visibility } : {}),
    ...(detail && args.access_gate ? { access_gate: args.access_gate } : {}),
  };
  if (Object.keys(patch).length) {
    expectOk(
      await ctx.transport.call('updatePublishedPage', { params: { public_id: publicId }, body: patch }),
      'Applying the settings'
    );
  }
  const verified = await verify(ctx, publicId, null);
  return ok({ ...pageResult(verified), sha256_index: verified.sha256_index, verified: true, uploaded: [], kept: [] });
}

export const publishLiveArtifact = defineTool({
  name: 'publish_live_artifact',
  title: 'Publish a Live Artifact',
  description:
    'Publishes a web page, private by default, then reads it back and checks the served bytes. Pass exactly one ' +
    'source: files (inline content or file_id), edits (exact-once replacements on a page you pass as page), ' +
    'staged_upload_id, or artifact_id. With page, files you do not resend are kept unchanged and omitted settings ' +
    'stay as they are. Large bundles: stage_live_artifact_upload. Wider than the key allows returns ' +
    'needs_confirmation.',
  toolset: 'live_artifacts',
  scope: PUBLISH_SCOPE,
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  inputSchema: {
    page: pageInput.optional().describe('Republish this page (its /p/ URL or public id). Required with edits.'),
    files: z.array(fileInput).min(1).max(50).optional(),
    edits: z.array(editInput).min(1).max(50).optional(),
    staged_upload_id: uuidSchema.optional().describe('From stage_live_artifact_upload, after every PUT.'),
    artifact_id: objectIdSchema.optional().describe('A Bike4Mind artifact to publish or, with page, republish.'),
    ...settingsInput,
    access_gate: PublishAccessGateRequestSchema.optional().describe(
      'A passphrase or email-domain gate. Needs a public page or a live share link.'
    ),
  },
  outputSchema: envelope(
    z.object({
      public_id: z.string(),
      url: z.string(),
      visibility: z.string(),
      access_gate: z.object({ kind: z.string() }).nullable(),
      sha256_index: z.string().nullable(),
      verified: z.boolean(),
      uploaded: z.array(z.string()),
      kept: z.array(z.string()),
    })
  ),
  handler: (raw, ctx) =>
    runStep(async () => {
      const args = raw as Args;
      const sources = (['files', 'edits', 'staged_upload_id', 'artifact_id'] as const).filter(
        k => args[k] !== undefined
      );
      if (sources.length !== 1) {
        return fail('Pass exactly one of files, edits, staged_upload_id or artifact_id.');
      }
      if (args.edits && !args.page) return fail('edits change an existing page: pass it as page.');

      const detail = args.page ? await getDetail(ctx, await resolvePublicId(ctx, args.page)) : null;

      if (args.files) return publishBundle(ctx, args, detail, decodeFiles(args.files));
      if (args.edits) {
        const d = detail!;
        if (d.source.artifact_type) {
          return fail(
            `This page is rendered from a chat artifact, so its index.html cannot be edited. Republish it with ` +
              `artifact_id: ${d.source.artifact_id ?? '(the artifact it came from)'} after changing the artifact.`
          );
        }
        return publishBundle(ctx, args, d, await applyEdits(ctx, d, args.edits));
      }
      if (args.artifact_id) return publishFromArtifact(ctx, args, args.artifact_id, detail);

      const staged = Object.keys(settingsInput).concat('access_gate', 'page');
      const extra = staged.filter(k => (args as Record<string, unknown>)[k] !== undefined);
      if (extra.length) {
        return fail(
          `A staged upload already carries its settings; drop ${extra.join(', ')} and change them with update_live_artifact after.`
        );
      }
      const page = await finalizeDraft(ctx, args.staged_upload_id!);
      const verified = await verify(ctx, page.public_id, null);
      return ok({
        ...pageResult(verified),
        sha256_index: verified.sha256_index,
        verified: true,
        uploaded: [],
        kept: [],
      });
    }),
});
