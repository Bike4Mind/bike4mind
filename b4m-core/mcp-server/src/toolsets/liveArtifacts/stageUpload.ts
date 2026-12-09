import { z } from 'zod';
import { objectIdSchema } from '../../ids';
import { envelope, fail, ok } from '../../results';
import { defineTool } from '../../tool';
import { createDraft, mimeFor, pageFields, settingsInput, uploadBody, type Settings } from './draft';
import { addNote, getDetail, pageInput, PUBLISH_SCOPE, resolvePublicId, runStep } from './shared';

const stagedFile = z
  .object({
    path: z.string().min(1),
    size: z.number().int().nonnegative().optional().describe('Bytes; required unless file_id is set.'),
    mime_type: z.string().optional().describe('Default: from the extension.'),
    file_id: objectIdSchema.optional().describe('A stored Bike4Mind file to copy in; needs files:read.'),
  })
  .strict();

/** POSIX single-quoting: safe to paste into a shell whatever the value holds. */
const shq = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`;

export const stageLiveArtifactUpload = defineTool({
  name: 'stage_live_artifact_upload',
  title: 'Stage a Live Artifact upload',
  description:
    'Starts a publish for a bundle too large to send inline: returns staged_upload_id and one upload URL, header ' +
    'set and ready curl line per file. PUT each file, then call publish_live_artifact with staged_upload_id. With ' +
    'page, files you do not list are kept unchanged and omitted settings stay as they are. Private by default. ' +
    'The URLs expire in minutes.',
  toolset: 'live_artifacts',
  scope: PUBLISH_SCOPE,
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  inputSchema: {
    page: pageInput.optional().describe('Republish this page.'),
    files: z.array(stagedFile).min(1).max(50),
    ...settingsInput,
  },
  outputSchema: envelope(
    z.object({
      staged_upload_id: z.string(),
      uploads: z.array(
        z.object({
          path: z.string(),
          url: z.string(),
          headers: z.record(z.string(), z.string()),
          expires_at: z.string(),
          curl: z.string(),
        })
      ),
      kept: z.array(z.string()),
    })
  ),
  handler: (args, ctx) =>
    runStep(async () => {
      const entries = [];
      for (const f of args.files) {
        if (f.file_id) {
          if (f.size !== undefined || f.mime_type)
            return fail(`${f.path}: a file_id entry takes no size or mime_type.`);
          entries.push({ path: f.path, file_id: f.file_id });
        } else {
          if (f.size === undefined) return fail(`${f.path}: size is required.`);
          entries.push({ path: f.path, size: f.size, mime_type: f.mime_type ?? mimeFor(f.path) });
        }
      }
      const detail = args.page ? await getDetail(ctx, await resolvePublicId(ctx, args.page)) : null;
      const body = uploadBody(await pageFields(ctx, detail, args as Settings), detail, entries);
      const draft = await createDraft(ctx, body);
      const mime = new Map(entries.map(e => [e.path, 'mime_type' in e ? e.mime_type : '']));
      const uploads = draft.upload_urls.map(u => {
        const headers = { ...u.headers, 'Content-Type': mime.get(u.path) || 'application/octet-stream' };
        const flags = Object.entries(headers).map(([k, v]) => `-H ${shq(`${k}: ${v}`)}`);
        return {
          path: u.path,
          url: u.url,
          headers,
          expires_at: u.expires_at,
          curl: ['curl -fsS -X PUT', ...flags, `--data-binary @${shq(u.path)}`, shq(u.url)].join(' '),
        };
      });
      const listed = new Set(entries.map(e => e.path));
      const result = ok({
        staged_upload_id: draft.draft_id,
        uploads,
        kept: (detail?.files ?? []).filter(f => !listed.has(f.path)).map(f => f.path),
      });
      // The upload route replaces the page's source, as on a files republish (publish.ts).
      const linked = detail?.source.artifact_id;
      return linked
        ? addNote(
            result,
            `Publishing this upload unlinks the page from artifact ${linked}: publishing that artifact with ` +
              'artifact_id and this page is then refused. Republish with files or a staged upload from there on.'
          )
        : result;
    }),
});
