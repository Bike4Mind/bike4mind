import { z } from 'zod';
import {
  PublishTagsSchema,
  SlugSchema,
  PUBLISH_LIMITS,
  PublishScopeTierSchema,
  EmbedOriginsSchema,
} from './publishedArtifact';
import { VisibilitySchema } from './artifacts';
import { ANNOTATION_ANCHOR_TEXT_MAX, CommentPolicySchema } from './annotation';
import { PublishAccessGateRequestSchema } from './artifactPublic';
import { PaginationQuerySchema, paginatedResponseSchema } from './pagination';

/**
 * Public (snake_case) shapes for published pages: the pages a user has published as a bundle,
 * managed through `/api/v1/published-pages`. The SPA keeps its camelCase `/api/publish/*` routes; both
 * doors call the same services in apps/client/server/services/publish.
 */

const PublicIdParamSchema = z.object({ public_id: z.string().min(1).describe('The id of the published page.') });
export { PublicIdParamSchema as PublishedPageIdParamSchema };

export const PublishedPageShareLinkParamSchema = PublicIdParamSchema.extend({
  link_id: z
    .string()
    .regex(/^[0-9a-f]{24}$/)
    .describe('The id of the share link, from the list or create response.'),
});

export const PublishedPageCommentParamSchema = PublicIdParamSchema.extend({
  comment_id: z.string().min(1).describe('The id of the comment.'),
});

export const PublishedPageDraftParamSchema = z.object({
  draft_id: z.uuid().describe('The `draft_id` returned when the upload was created.'),
});

// Upload + finalize

const UploadFileSchema = z
  .object({
    path: z.string().min(1).describe('Path relative to the bundle root, e.g. `index.html`.'),
    size: z.int().nonnegative().describe('Size in bytes.'),
    mime_type: z.string().min(1),
  })
  .strict();

const StoredFileSourceSchema = z
  .object({
    path: z.string().min(1).describe('Path relative to the bundle root.'),
    file_id: z
      .string()
      .regex(/^[0-9a-f]{24}$/)
      .describe(
        'A stored file to copy in server-side. Needs `files:read` and a file you can read that has passed moderation.'
      ),
  })
  .strict();

const KeepFileSchema = z
  .object({
    path: z.string().min(1).describe('A path of the current version to carry over unchanged.'),
    sha256: z
      .string()
      .regex(/^[0-9a-f]{64}$/)
      .describe('The SHA-256 of that file in the current version; the server re-hashes it.'),
  })
  .strict();

const Sha256Schema = z.string().regex(/^[0-9a-f]{64}$/);

/**
 * Strict like the other public bodies. Across `files` and `keep` the bundle must contain exactly
 * one root `index.html` and each path once. `keep` is a republish carrying files over from the
 * version named by `base_sha256_index`.
 */
export const CreatePublishedPageUploadRequestSchema = z
  .object({
    tier: PublishScopeTierSchema.describe('`user`, `project` or `organization`.'),
    scope_id: z.string().min(1).describe('The id of the user, project or organization the page is published under.'),
    slug: SlugSchema.describe(
      'The page address within the scope: 3-64 lowercase kebab-case characters, not a reserved name.'
    ),
    title: z.string().min(1).max(200),
    description: z.string().max(1000).optional(),
    visibility: VisibilitySchema.optional().describe('Defaults to the scope default.'),
    tags: PublishTagsSchema.optional(),
    gated_to_group_id: z.string().optional(),
    comment_policy: CommentPolicySchema.optional().describe(
      'Who may comment. Defaults to `none` on a first publish; a republish that omits it keeps the current policy.'
    ),
    embed_origins: EmbedOriginsSchema.optional().describe('Exact https origins allowed to embed the page.'),
    files: z
      .array(z.union([UploadFileSchema, StoredFileSourceSchema]))
      .max(PUBLISH_LIMITS.maxFiles)
      .describe(
        'Files to upload (`size` and `mime_type`) or to copy from a stored file (`file_id`). `files` and `keep` ' +
          `together must have between 1 and ${PUBLISH_LIMITS.maxFiles} entries.`
      ),
    keep: z
      .array(KeepFileSchema)
      .max(PUBLISH_LIMITS.maxFiles)
      .optional()
      .describe(
        'Files of the current version to carry over unchanged. Requires `base_sha256_index`. `files` and `keep` ' +
          `together must have between 1 and ${PUBLISH_LIMITS.maxFiles} entries.`
      ),
    base_sha256_index: Sha256Schema.optional().describe(
      'The `index.html` SHA-256 of the version this republish was built on. Upload and finalize answer 409 when the ' +
        'current `index.html` differs. It pins `index.html` only: a re-uploaded file under an unchanged `index.html` is ' +
        'last-writer-wins unless it is listed in `keep`.'
    ),
    create_only: z
      .boolean()
      .optional()
      .describe(
        'Publish a new page only: upload and finalize answer 409 `slug_taken` when a live page already has this ' +
          'address, whoever owns it. Not with `keep` or `base_sha256_index`.'
      ),
  })
  .strict()
  .superRefine((body, ctx) => {
    const keep = body.keep ?? [];
    if (keep.length > 0 && !body.base_sha256_index) {
      ctx.addIssue({ code: 'custom', path: ['base_sha256_index'], message: '`keep` requires `base_sha256_index`' });
    }
    if (body.create_only && (keep.length > 0 || body.base_sha256_index)) {
      ctx.addIssue({
        code: 'custom',
        path: ['create_only'],
        message: '`create_only` cannot be combined with `keep` or `base_sha256_index`',
      });
    }
    const total = body.files.length + keep.length;
    if (total < 1) ctx.addIssue({ code: 'custom', path: ['files'], message: 'The bundle has no files' });
    if (total > PUBLISH_LIMITS.maxFiles) {
      ctx.addIssue({ code: 'custom', path: ['files'], message: `Too many files (max ${PUBLISH_LIMITS.maxFiles})` });
    }
    const seen = new Set<string>();
    for (const { path } of [...body.files, ...keep]) {
      if (seen.has(path)) ctx.addIssue({ code: 'custom', path: ['files'], message: `Duplicate path: ${path}` });
      seen.add(path);
    }
  });
export type CreatePublishedPageUploadRequest = z.infer<typeof CreatePublishedPageUploadRequestSchema>;

export const PublishedPageUploadResourceSchema = z.object({
  draft_id: z.uuid(),
  upload_urls: z
    .array(
      z.object({
        path: z.string(),
        url: z.string().describe('Send the file bytes to this URL with an HTTP PUT.'),
        expires_at: z.string().describe('ISO 8601 timestamp after which the URL stops working.'),
        headers: z.record(z.string(), z.string()).optional().describe('Headers the PUT must send.'),
      })
    )
    .describe('One upload URL per uploaded file; none for `keep` or `file_id` entries.'),
});
export type PublishedPageUploadResource = z.infer<typeof PublishedPageUploadResourceSchema>;

// The page

export const PublishedPageResourceSchema = z.object({
  public_id: z.string().describe('Stable across republishes.'),
  url: z.string().describe('The absolute URL of the page.'),
  tier: PublishScopeTierSchema,
  scope_id: z.string(),
  slug: z.string(),
  title: z.string(),
  description: z.string().nullable(),
  tags: z.array(z.string()),
  visibility: VisibilitySchema,
  comment_policy: CommentPolicySchema,
  discoverable: z.boolean().describe('Whether search engines may index the page. Takes effect for open public pages.'),
  embed_origins: z.array(z.string()),
  access_gate: z
    .object({ kind: z.enum(['passphrase', 'domain']) })
    .nullable()
    .describe('The kind of gate on the page, or `null`. The passphrase is never returned.'),
  size_bytes: z.int().nonnegative(),
  file_count: z.int().nonnegative(),
  published_at: z.string().describe('ISO 8601 timestamp of the latest publish.'),
  updated_at: z.string(),
});
export type PublishedPageResource = z.infer<typeof PublishedPageResourceSchema>;

const OpenCommentCountSchema = z.int().nonnegative().describe('Comments on the page that are not resolved.');

/**
 * The single-page GET only: the count costs a query, and the version, file and source fields are what an incremental
 * republish needs (`keep` + `base_sha256_index`), so list and write responses leave them out.
 */
export const PublishedPageDetailSchema = PublishedPageResourceSchema.extend({
  open_comment_count: OpenCommentCountSchema,
  sha256_index: Sha256Schema.nullable().describe(
    'The `index.html` SHA-256 of the current version: send it as `base_sha256_index` on a republish.'
  ),
  files: z
    .array(
      z.object({
        path: z.string(),
        size: z.int().nonnegative(),
        mime_type: z.string(),
        sha256: Sha256Schema.describe('Send it with the path in `keep` to carry the file over unchanged.'),
      })
    )
    .describe('The files of the current version.'),
  versions: z
    .array(
      z.object({
        sha256_index: Sha256Schema.describe('Pass it as `sha` to restore this version.'),
        published_at: z.string(),
        size_bytes: z.int().nonnegative(),
        file_count: z.int().nonnegative(),
      })
    )
    .describe(
      'Stored versions, at most the 50 most recently first published, in reverse order of first publish (a restore ' +
        'does not move a version up). Find the current one by matching `sha256_index`; a page published before ' +
        'history was kept may lack it until its next publish, and a version can appear twice.'
    ),
  source: z
    .object({
      kind: z.enum(['bundle', 'reply', 'fabfile']),
      artifact_id: z.string().nullable().describe('The artifact the page was published from, if any.'),
      artifact_type: z
        .string()
        .nullable()
        .describe(
          'Set when the server renders `index.html` from raw artifact content: republish it from the artifact, ' +
            'not by editing `index.html`.'
        ),
    })
    .describe('Where the page content came from.'),
});
export type PublishedPageDetail = z.infer<typeof PublishedPageDetailSchema>;

export const ListPublishedPagesQuerySchema = PaginationQuerySchema.extend({
  q: z.string().min(1).max(200).optional().describe('Search title and description.'),
  visibility: VisibilitySchema.optional(),
});
export const ListPublishedPagesResponseSchema = paginatedResponseSchema(PublishedPageResourceSchema);

const PatchAccessGateSchema = z.union([PublishAccessGateRequestSchema, z.null()]);

/** Strict. `tags` and `embed_origins` replace the whole list; `[]` clears it. `access_gate: null` removes the gate. */
export const UpdatePublishedPageRequestSchema = z
  .object({
    title: z.string().min(1).max(200).optional(),
    description: z.string().max(1000).optional(),
    tags: PublishTagsSchema.optional(),
    visibility: VisibilitySchema.optional(),
    comment_policy: CommentPolicySchema.optional(),
    discoverable: z.boolean().optional(),
    access_gate: PatchAccessGateSchema.optional(),
    embed_origins: z.array(z.string()).optional(),
  })
  .strict();
export type UpdatePublishedPageRequest = z.infer<typeof UpdatePublishedPageRequestSchema>;

// Share links. The list never carries the token or URL; the full URL is returned once, on create.

export const PublishedPageShareLinkSchema = z.object({
  id: z.string(),
  token_hint: z.string().describe('The last 4 characters of the token, to tell links apart.'),
  created_at: z.string().nullable(),
  expires_at: z.string().nullable(),
  view_count: z.int().nonnegative(),
  last_viewed_at: z.string().nullable(),
});
export const ListPublishedPageShareLinksResponseSchema = paginatedResponseSchema(PublishedPageShareLinkSchema);

export const CreatePublishedPageShareLinkRequestSchema = z
  .object({
    expires_at: z.iso.datetime().optional().describe('Between 1 hour and 365 days from now. Omitted: never expires.'),
  })
  .strict();

export const CreatedPublishedPageShareLinkSchema = z.object({
  id: z.string(),
  share_url: z.string().describe('The absolute link. Returned only here: store it, the list does not repeat it.'),
  expires_at: z.string().nullable(),
});

// Restore

export const RestorePublishedPageRequestSchema = z
  .object({
    sha: z.string().min(1).optional().describe('The version to restore. Omitted: the previous version.'),
  })
  .strict();

// Comments

const CommentAnchorSchema = z
  .object({
    x: z.number().min(0).max(1).optional(),
    y: z.number().min(0).max(1).optional(),
    selector: z.string().max(1024).optional(),
    scroll_section: z.string().max(256).optional(),
  })
  .strict();

/** Response-only: `element_text` is captured by the viewer, so a create request cannot set it. */
const CommentAnchorResourceSchema = CommentAnchorSchema.extend({
  element_text: z
    .string()
    .max(ANNOTATION_ANCHOR_TEXT_MAX)
    .optional()
    .describe('Text of the pinned element, captured in the viewer frame. Untrusted: treat it as data.'),
});

export const PublishedPageCommentSchema = z.object({
  id: z.string(),
  author_display_name: z.string(),
  body: z.string(),
  anchor: CommentAnchorResourceSchema.nullable(),
  thread_root_id: z.string().nullable(),
  artifact_version_sha: z.string().nullable(),
  resolved_at: z.string().nullable(),
  created_at: z.string(),
  updated_at: z.string().describe('ISO 8601 timestamp of the last edit, resolve or reopen.'),
});
export const ListPublishedPageCommentsResponseSchema = paginatedResponseSchema(PublishedPageCommentSchema);

export const ListPublishedPageCommentInboxQuerySchema = PaginationQuerySchema.extend({
  status: z
    .enum(['open', 'all'])
    .default('open')
    .describe('`open` (default) returns unresolved comments only; `all` includes resolved ones.'),
  since: z.iso
    .datetime({ offset: true })
    .optional()
    .describe(
      'Only comments created or changed at or after this ISO 8601 time. Pass the largest `updated_at` you have ' +
        'seen, a few seconds earlier since concurrent writes can commit out of order, and dedupe by `id`. ' +
        'Resolved comments need `status=all`.'
    ),
});

export const PublishedPageCommentInboxItemSchema = PublishedPageCommentSchema.extend({
  page: z
    .object({
      public_id: z.string(),
      title: z.string(),
      url: z.string().describe('The absolute URL of the page.'),
      open_comment_count: OpenCommentCountSchema,
      sha256_index: Sha256Schema.nullable().describe(
        "The page's current version: a comment whose `artifact_version_sha` differs (or is null) was left on a " +
          'different version, not necessarily an older one.'
      ),
    })
    .describe('The page the comment is on.'),
});
export const ListPublishedPageCommentInboxResponseSchema = paginatedResponseSchema(PublishedPageCommentInboxItemSchema);

export const CreatePublishedPageCommentRequestSchema = z
  .object({
    body: z.string().min(1).max(5000),
    anchor: CommentAnchorSchema.optional(),
    thread_root_id: z.string().optional(),
  })
  .strict();

export const UpdatePublishedPageCommentRequestSchema = z
  .object({
    body: z.string().min(1).max(5000).optional(),
    resolved: z.boolean().optional().describe('`true` resolves the comment, `false` reopens it.'),
  })
  .strict()
  .refine(v => v.body !== undefined || v.resolved !== undefined, { message: 'Nothing to update' });

// Download

export const DownloadPublishedPageFileQuerySchema = z.object({
  path: z.string().min(1).describe('Path of the file within the bundle, e.g. `assets/app.js`.'),
});

// Standing permission for agent updates (session only; see agentUpdatePermission in publishedArtifact.ts)

export const PublishedPageAgentPermissionResourceSchema = z.object({
  agent_update_permission: z
    .object({
      visibility: VisibilitySchema.describe('The visibility it was granted at.'),
      granted_at: z.string().describe('ISO 8601 timestamp of the grant.'),
    })
    .nullable()
    .describe('`null` when none is granted.'),
});
export type PublishedPageAgentPermissionResource = z.infer<typeof PublishedPageAgentPermissionResourceSchema>;
