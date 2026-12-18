import { z } from 'zod';
import { paginatedResponseSchema } from './pagination';

/**
 * Wire schemas for the public `/api/v1/projects` contracts (api-contract/contracts/projects.contract.ts).
 * Deliberately narrower than IProject: sharing state (`users`, `groups`, `isGlobalRead/Write`), system
 * prompts and soft-delete markers are never published. A field added here can never be removed, so
 * only what an integrator needs to find a project and see what it groups is on the wire.
 *
 * Imported directly (never through the schemas barrel) by the contract and OpenAPI layers, so keep
 * this file free of `@bike4mind/*` imports - the CI spec job loads it without building anything.
 */

/** Upper bound on ids attached at create time; keeps the access lookup a bounded `$in`. */
export const MAX_PROJECT_CREATE_IDS = 500;

export const ProjectResourceSchema = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string(),
  session_ids: z
    .array(z.string())
    .describe('Sessions grouped in the project. Anyone the project is shared with can read them.'),
  file_ids: z
    .array(z.string())
    .describe('Files grouped in the project. Anyone the project is shared with can read them.'),
  created_at: z.string().nullable().describe('ISO 8601 timestamp.'),
  updated_at: z.string().nullable().describe('ISO 8601 timestamp.'),
});
export type ProjectResource = z.infer<typeof ProjectResourceSchema>;

export const ListProjectsResponseSchema = paginatedResponseSchema(ProjectResourceSchema);
export type ListProjectsResponse = z.infer<typeof ListProjectsResponseSchema>;

/**
 * `id` is a plain string on purpose: a malformed id must answer 404 (CONVENTIONS.md status table),
 * and a path-param schema failure would answer 422.
 */
export const ProjectIdParamSchema = z.object({
  id: z.string().min(1),
});

export const PROJECT_NAME_REQUIRED_MESSAGE = 'Project name is required.';

/**
 * Matches one visible character: anything outside whitespace, control and format characters,
 * variation selectors and blank fillers. A single non-u character class, so it stays linear and
 * emits as a portable OpenAPI `pattern`; \uDB40 plus the low surrogates excludes the tag and
 * variation-selector supplement planes, while every other astral character still matches. \uDB40
 * must not precede \uDC00: under the u flag that pair reads as U+E0000 and breaks the range.
 * That surrogate-pair exclusion is code-unit based, so a consumer compiling the emitted pattern
 * with the u flag does not apply it; the server stays the stricter side and answers 422.
 */
const VISIBLE_CHARACTER_PATTERN =
  // eslint-disable-next-line no-control-regex, no-misleading-character-class -- these code units are what the class excludes
  /[^\s\u0000-\u001F\u007F-\u009F\u00AD\u034F\u061C\u115F\u1160\u17B4\u17B5\u180B-\u180F\u200B-\u200F\u202A-\u202E\u2060-\u206F\u2800\u3164\uFE00-\uFE0F\uFEFF\uFFA0\uFFF0-\uFFFB\uDC00-\uDFFF\uDB40]/;

/**
 * Rejects empty names and names with no visible character. Does not trim, so a padded name passes
 * through unchanged. `abort` keeps an empty name to a single issue.
 */
export const ProjectNameSchema = z
  .string()
  .min(1, { message: PROJECT_NAME_REQUIRED_MESSAGE, abort: true })
  .regex(VISIBLE_CHARACTER_PATTERN, PROJECT_NAME_REQUIRED_MESSAGE);

/**
 * Strict, so a camelCase `sessionIds`/`fileIds` (the SPA route's spelling) is a 422 rather than
 * silently dropped, which would create a project without the content the caller meant to attach.
 */
export const CreateProjectRequestSchema = z
  .object({
    name: ProjectNameSchema.describe('Unique among your live projects.'),
    description: z.string().min(1),
    organization_id: z
      .string()
      .min(1)
      .optional()
      .describe('Organization context for new content. Requires membership; immutable after creation.'),
    session_ids: z
      .array(z.string().min(1))
      .max(MAX_PROJECT_CREATE_IDS)
      .optional()
      .describe('Sessions to group in the project. Each must be readable by the caller.'),
    file_ids: z
      .array(z.string().min(1))
      .max(MAX_PROJECT_CREATE_IDS)
      .optional()
      .describe('Files to group in the project. Each must be readable by the caller.'),
  })
  .strict();
export type CreateProjectRequest = z.infer<typeof CreateProjectRequestSchema>;

/** Strict for the same reason as the create body. Omitted fields are left unchanged. */
export const UpdateProjectRequestSchema = z
  .object({
    name: ProjectNameSchema.optional().describe('Unique among your live projects.'),
    description: z.string().min(1).optional(),
  })
  .strict();
export type UpdateProjectRequest = z.infer<typeof UpdateProjectRequestSchema>;
