import { PublishAccessGateRequestSchema, type PublishedPageDetail } from '@bike4mind/common';
import { z } from 'zod';
import { MCP_INLINE_CONTENT_MAX_BYTES, type ToolContext } from '../../context';
import { artifactIdSchema, objectIdSchema, uuidSchema } from '../../ids';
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
  addNote,
  expectOk,
  getDetail,
  isConfirmation,
  pageInput,
  pageResult,
  PUBLISH_SCOPE,
  readFile,
  ReadbackUnavailable,
  READBACK_UNAVAILABLE_NOTE,
  resolvePublicId,
  runStep,
  sha256Hex,
  StepError,
  withNote,
} from './shared';

/**
 * A linear scan, not a regex: a backtracking pattern overflows the stack on a few MB. Whitespace and missing
 * padding pass, as Buffer.from accepts both.
 */
function isBase64(value: string): boolean {
  const s = value.replace(/\s+/g, '');
  let end = s.length;
  while (end > 0 && s.length - end < 2 && s.charCodeAt(end - 1) === 61) end--;
  if (end % 4 === 1 || (end < s.length && s.length % 4 !== 0)) return false;
  for (let i = 0; i < end; i++) {
    const c = s.charCodeAt(i);
    if (!((c >= 65 && c <= 90) || (c >= 97 && c <= 122) || (c >= 48 && c <= 57) || c === 43 || c === 47)) return false;
  }
  return true;
}

const fileInput = z
  .object({
    path: z.string().min(1).describe('Path in the bundle, e.g. `index.html` or `assets/app.js`.'),
    content: z.string().optional().describe('UTF-8 text.'),
    content_base64: z.string().refine(isBase64, 'not valid base64').optional().describe('Binary content, base64.'),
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

/** Occurrences of `needle`, overlapping ones included, so `aa` in `aaa` counts 2 and is refused as ambiguous. */
function countOf(text: string, needle: string): number {
  let n = 0;
  for (let i = text.indexOf(needle); i !== -1; i = text.indexOf(needle, i + 1)) n++;
  return n;
}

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
      let bytes;
      try {
        bytes = await readFile(ctx, detail.public_id, e.path);
      } catch (error) {
        if (!(error instanceof ReadbackUnavailable)) throw error;
        throw new StepError(
          fail(
            `edits[${i}]: this deployment cannot read published files back, so edits cannot be applied. Send files instead.`
          )
        );
      }
      try {
        // ignoreBOM keeps a leading BOM in the text, so an edit does not drop it from the file.
        texts.set(e.path, new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes));
      } catch {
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

type PublishVerification =
  { detail: PublishedPageDetail; verified: true } | { detail: PublishedPageDetail; verified: false; note: string };

/** Reads the page back after finalize and checks the served index.html bytes against what was sent or kept. */
async function verify(ctx: ToolContext, publicId: string, expectedIndex: string | null): Promise<PublishVerification> {
  const detail = await getDetail(ctx, publicId);
  if (expectedIndex && detail.sha256_index !== expectedIndex) {
    throw new StepError(
      fail(
        `Published, but the page's index.html is ${detail.sha256_index}, not the ${expectedIndex} this call sent. ` +
          'Another publish may have landed; read the page and republish if needed.'
      )
    );
  }
  let served;
  try {
    served = sha256Hex(await readFile(ctx, publicId, 'index.html'));
  } catch (error) {
    // The page is already live; an unreadable deployment reports it unverified instead of failing the write.
    if (error instanceof StepError) {
      return {
        detail,
        verified: false,
        note:
          error instanceof ReadbackUnavailable
            ? READBACK_UNAVAILABLE_NOTE
            : 'The served index.html could not be read back, so its bytes were not checked.',
      };
    }
    throw error;
  }
  if (served !== detail.sha256_index) {
    throw new StepError(
      fail(`Published, but the served index.html hashes to ${served}, not ${detail.sha256_index}. Republish it.`)
    );
  }
  return { detail, verified: true };
}

/** The structured answer for a verified or unverified publish; an unverified one carries the reason. */
function publishedAnswer(v: PublishVerification, rest: { uploaded: string[]; kept: string[] }) {
  const result = ok({ ...pageResult(v.detail), sha256_index: v.detail.sha256_index, verified: v.verified, ...rest });
  return v.verified ? result : addNote(result, `${v.note} The page is published.`);
}

/**
 * files and edits: draft, PUT, finalize, then the gate (with the widened visibility) as one PATCH. Every answer
 * after a step that may already have published says what is live and what of the call is still to apply.
 */
async function publishBundle(ctx: ToolContext, args: Args, detail: PublishedPageDetail | null, files: BundleFile[]) {
  await assertGateEnforceable(ctx, args, detail);
  const settings: Settings = { ...args };
  const gateVisibility = args.visibility ?? detail?.visibility ?? 'private';
  // A gate goes on with its visibility in one PATCH, so the new content is never served wider than before ungated.
  if (args.access_gate) settings.visibility = detail?.visibility ?? 'private';
  const body = uploadBody(await pageFields(ctx, detail, settings), detail, files.map(uploadEntry));
  const draft = await createDraft(ctx, body);
  await putFiles(ctx, draft, files);
  const applyGate = (publicId: string) =>
    `run update_live_artifact with page ${publicId}, the access_gate from this call and visibility ${gateVisibility}`;

  let page;
  try {
    page = await finalizeDraft(ctx, draft.draft_id);
  } catch (error) {
    // The confirmation replays finalize only, so the gate this call asked for would never follow it.
    if (!args.access_gate || !isConfirmation(error)) throw error;
    throw withNote(
      error,
      'Approving publishes the new content without the access gate from this call. Once wait_for_job reports ' +
        `done, ${applyGate(detail?.public_id ?? '(the public id the job reports)')}.`
    );
  }

  if (args.access_gate) {
    try {
      expectOk(
        await ctx.transport.call('updatePublishedPage', {
          params: { public_id: page.public_id },
          body: { access_gate: args.access_gate, visibility: gateVisibility },
        }),
        'Applying the access gate'
      );
    } catch (error) {
      throw withNote(
        error,
        `The new content is already live at ${page.public_id} (visibility ${page.visibility}) without the access ` +
          'gate from this call. ' +
          (isConfirmation(error)
            ? 'Approving applies the gate and the visibility.'
            : `Not applied: access_gate and visibility ${gateVisibility}. Fix the cause above, then ${applyGate(page.public_id)}.`)
      );
    }
  }

  const index = files.find(f => f.path === 'index.html');
  const expected = index && 'bytes' in index ? sha256Hex(index.bytes) : !index && detail ? detail.sha256_index : null;
  const verified = await verify(ctx, page.public_id, expected);
  const sent = new Set(files.map(f => f.path));
  const result = publishedAnswer(verified, {
    uploaded: files.map(f => f.path),
    kept: (detail?.files ?? []).filter(f => !sent.has(f.path)).map(f => f.path),
  });
  // The upload route replaces the page's source, so the artifact link does not survive a files republish.
  const linked = detail?.source.artifact_id;
  return linked
    ? addNote(
        result,
        `This page is no longer linked to artifact ${linked}: publishing that artifact with artifact_id and this ` +
          'page is now refused. Republish with files from here on.'
      )
    : result;
}

/**
 * The settings PATCH that follows an artifact publish. A first publish already carries visibility and the gate in
 * its body; a republish keeps the page's own unless this call passes them.
 */
function settingsPatch(args: Args, republished: boolean) {
  return {
    ...(args.title !== undefined ? { title: args.title } : {}),
    ...(args.description !== undefined ? { description: args.description } : {}),
    ...(args.tags !== undefined ? { tags: args.tags } : {}),
    ...(args.comment_policy !== undefined ? { comment_policy: args.comment_policy } : {}),
    ...(republished && args.visibility !== undefined ? { visibility: args.visibility } : {}),
    ...(republished && args.access_gate ? { access_gate: args.access_gate } : {}),
  };
}

/** POST republish; a confirmation answer names the settings of this call it will not apply. */
async function republish(ctx: ToolContext, artifactId: string, pending: string, publicId?: string) {
  try {
    const raw = await ctx.transport.call('republishArtifact', {
      params: { id: artifactId },
      ...(publicId ? { query: { public_id: publicId } } : {}),
    });
    // Reached only after the first publish's 409, so no page of the caller's means the derived slug is taken.
    if (!publicId && raw.status === 404) {
      throw new StepError(
        fail('Another of your pages already uses this address. Use publish_live_artifact with artifact_id and a slug.')
      );
    }
    const res = expectOk(raw, 'Republishing the artifact');
    return (res.json as { public_id?: string } | undefined)?.public_id;
  } catch (error) {
    // The confirmation replays the republish only; the settings of this call are not part of it.
    if (!pending || !isConfirmation(error)) throw error;
    throw withNote(
      error,
      `Approving republishes the content only. Not applied: ${pending}. Once wait_for_job reports done, run ` +
        `update_live_artifact with page ${publicId ?? '(the public id the job reports)'} and those settings.`
    );
  }
}

/**
 * `republishExisting` is the old CLI tool's behavior, kept for its alias: when the artifact already has a page,
 * the first publish's 409 becomes a republish of the caller's newest page for it.
 */
async function publishFromArtifact(
  ctx: ToolContext,
  args: Args,
  artifactId: string,
  detail: PublishedPageDetail | null,
  { republishExisting = false } = {}
) {
  await assertGateEnforceable(ctx, args, detail);
  let patch = settingsPatch(args, detail !== null);
  let pending = Object.keys(patch).join(', ');

  let publicId: string;
  if (detail) {
    if (detail.source.artifact_id !== artifactId) {
      throw new StepError(fail('That page was not published from this artifact. Leave page out to publish it anew.'));
    }
    // The republish route refreshes only the caller's own user-tier pages.
    if (detail.tier !== 'user') {
      throw new StepError(
        fail(`This page is a ${detail.tier} page, which an artifact republish cannot refresh. Republish it with files.`)
      );
    }
    const republished = await republish(ctx, artifactId, pending, detail.public_id);
    // A server that ignores public_id refreshes the newest page for the artifact; say so rather than patch this one.
    if (republished !== detail.public_id) {
      throw new StepError(
        fail(
          `The server republished page ${republished ?? '(unknown)'}, not ${detail.public_id}, from this artifact. ` +
            `None of the settings in this call were applied. Check that page, and republish ${detail.public_id} with files instead.`
        )
      );
    }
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
    if (res.status === 409 && republishExisting) {
      patch = settingsPatch(args, true);
      pending = Object.keys(patch).join(', ');
      const republished = await republish(ctx, artifactId, pending);
      if (!republished) throw new StepError(fail('The artifact was republished but its page id was not returned.'));
      publicId = republished;
    } else if (res.status === 409) {
      throw new StepError(
        fail('The artifact may already have a page: pass that page as page to republish it, or choose another slug.')
      );
    } else {
      try {
        publicId = (expectOk(res, 'Publishing the artifact').json as { public_id: string }).public_id;
      } catch (error) {
        // The confirmation replays the publish only; the settings of this call are not part of it.
        if (!pending || !isConfirmation(error)) throw error;
        throw withNote(
          error,
          `Approving publishes the page only. Not applied: ${pending}. Once wait_for_job reports done, run ` +
            'update_live_artifact with page (the public id the job reports) and those settings.'
        );
      }
    }
  }

  if (pending) {
    try {
      expectOk(
        await ctx.transport.call('updatePublishedPage', { params: { public_id: publicId }, body: patch }),
        'Applying the settings'
      );
    } catch (error) {
      const live = `The artifact's content is already live at ${publicId}. `;
      throw withNote(
        error,
        isConfirmation(error)
          ? `${live}Approving applies: ${pending}.`
          : `${live}Not applied: ${pending}. Fix the cause above, then run update_live_artifact with page ` +
              `${publicId} and those settings.`
      );
    }
  }
  const verified = await verify(ctx, publicId, null);
  return publishedAnswer(verified, { uploaded: [], kept: [] });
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
    artifact_id: artifactIdSchema.optional().describe('A Bike4Mind artifact to publish or, with page, republish.'),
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
  stdioAliases: [
    {
      name: 'publish_artifact',
      inputSchema: {
        artifactId: artifactIdSchema.describe('The artifact id'),
        visibility: z
          .enum(['public', 'private'])
          .optional()
          .describe("Who can open the link. Omit to keep an existing page's visibility; a first publish is private."),
        title: settingsInput.title.describe("Page title; defaults to the artifact's title"),
      },
      mapArgs: ({ artifactId, visibility, title }) => ({ artifact_id: artifactId, visibility, title }),
      handler: (args, ctx) =>
        runStep(() =>
          publishFromArtifact(ctx, args as Args, String(args.artifact_id), null, { republishExisting: true })
        ),
    },
  ],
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
      // publishArtifact takes no tier or scope_id, so they would be dropped silently.
      if (args.artifact_id && (args.tier !== undefined || args.scope_id !== undefined)) {
        return fail('An artifact page is always made under you: drop tier and scope_id.');
      }

      const detail = args.page ? await getDetail(ctx, await resolvePublicId(ctx, args.page)) : null;

      if (args.files) return publishBundle(ctx, args, detail, decodeFiles(args.files));
      if (args.edits) {
        const d = detail!;
        // Pages published before the type was stored carry only the artifact id; they came from an artifact too.
        if (d.source.artifact_type || d.source.artifact_id) {
          const cannot = 'This page is published from a chat artifact, so its index.html cannot be edited.';
          return fail(
            d.tier === 'user' && d.source.artifact_id
              ? `${cannot} Change the artifact, then republish it with artifact_id: ${d.source.artifact_id}, or ` +
                  'replace the page files with files.'
              : `${cannot} Replace the page files with files.`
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
      return publishedAnswer(verified, { uploaded: [], kept: [] });
    }),
});
