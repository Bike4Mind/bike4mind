import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { open, realpath } from 'node:fs/promises';
import { basename, resolve, sep } from 'node:path';
import { z } from 'zod';
import type { McpServer, RegisteredTool } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult, ServerNotification } from '@modelcontextprotocol/sdk/types.js';
import {
  ApiKeyScope,
  ArtifactTypeSchema,
  CreateArtifactRequestSchema,
  DEFAULT_TTS_PROVIDER,
  ImageModels,
  joinReplySlots,
  PROMPT_TEXT_MAX,
  ProjectNameSchema,
  PublishVisibilitySchema,
  questReplyText,
  SLUG_OWNED_BY_OTHER,
  SOUND_EFFECTS_MAX_INPUT_CHARS,
  ttsRequestSchema,
  type GeneratedAudioResponse,
  type TTSRequest,
  type UploadUrlRequest,
  type UploadUrlResponse,
  type PublicImageJob,
} from '@bike4mind/common';
import { resolveSupportedMimeType } from '@bike4mind/utils';
import { B4mApiError } from '@bike4mind/sdk';
import {
  apiErrorCode,
  apiErrorRetryAfterSeconds,
  apiErrorStatus,
  B4mApiClient,
  mapApiError,
  mapBobApiError,
  type BobAgentComparison,
  type BobAgentRun,
  type BobOrganizationId,
  type BobRecentRow,
  type CreateArtifactArgs,
  type QuestResponse,
  type RawDataLake,
  type RawNotebook,
  type RawProject,
  NOTEBOOK_ID_PATTERN,
} from './b4mApiClient.js';
import { RESEARCH_TOOL_META, registerResearchTools } from './researchTools.js';
import { LAKE_FOLLOW_TOOL_META, registerLakeFollowTools } from './lakeFollowTools.js';
import { FUNCTION_TOOL_META, registerFunctionTools } from './functionTools.js';
import { logger } from '../utils/Logger.js';

/** Static metadata for each tool, used for registration and the `mcp serve` help text. */
export interface ToolMeta {
  name: string;
  title: string;
  description: string;
  /** API-key scope the tool needs; named in a 403 error so callers know what to grant. */
  scope: string;
}

export const TOOL_META: ToolMeta[] = [
  {
    name: 'list_notebooks',
    title: 'List notebooks',
    description: "List the caller's Bike4Mind notebooks (sessions).",
    scope: 'notebooks:read',
  },
  {
    name: 'get_notebook',
    title: 'Get notebook',
    description: 'Fetch a single notebook by id.',
    scope: 'notebooks:read',
  },
  {
    name: 'create_notebook',
    title: 'Create notebook',
    description:
      'Create a new notebook, optionally inside a project or grounded in a data lake (dataLakeId, see list_lakes). Defaults the name to "New Notebook" when omitted.',
    scope: 'notebooks:write',
  },
  {
    name: 'rename_notebook',
    title: 'Rename notebook',
    description: 'Rename a notebook.',
    scope: 'notebooks:write',
  },
  {
    name: 'clone_notebook',
    title: 'Clone notebook',
    description: 'Clone a notebook into a new one; returns the new notebook.',
    scope: 'notebooks:write',
  },
  {
    name: 'delete_notebook',
    title: 'Delete notebook',
    description:
      'Permanently delete a notebook and the files its owner uploaded to it; this cannot be undone through the API. Requires confirm: true. On a conflict (409) nothing was deleted, so retry.',
    scope: 'notebooks:write',
  },
  {
    name: 'list_projects',
    title: 'List projects',
    description: 'List the Bike4Mind projects the caller can access, including ones shared with them.',
    scope: 'projects:read',
  },
  {
    name: 'get_project',
    title: 'Get project',
    description: 'Fetch a single project by id.',
    scope: 'projects:read',
  },
  {
    name: 'create_project',
    title: 'Create project',
    description:
      'Create a new project. Pass the returned id as projectId to create_notebook to create notebooks inside it.',
    scope: 'projects:write',
  },
  {
    name: 'send_message',
    title: 'Send message',
    description:
      'Send a chat message and wait for the assistant reply, reporting progress while it is generated; returns the cited sources (citables) the answer was grounded in. Fails on an errored or stopped turn, and stops the turn when the call is cancelled.',
    scope: 'ai:chat',
  },
  {
    name: 'search_knowledge_base',
    title: 'Search knowledge base',
    description: "Semantic search across the caller's notebooks.",
    scope: 'notebooks:read',
  },
  {
    name: 'list_lakes',
    title: 'List data lakes',
    description:
      "List the data lakes the caller can reach. Pass a lake's id as dataLakeId to create_notebook to ground a notebook in it. " +
      'The research config and proposal tools need canManage: true on the lake. accessReason says why the caller can ' +
      'see each lake (owner, manager, organization, shared, tag, followed or public). Every public lake is listed by default; ' +
      'pass public_lakes: "followed" to drop public lakes the caller does not follow.',
    scope: 'datalake:read',
  },
  ...LAKE_FOLLOW_TOOL_META,
  { name: 'list_files', title: 'List files', description: "Search the caller's files.", scope: 'files:read' },
  {
    name: 'get_file',
    title: 'Get file',
    description: "Fetch a file's metadata and a signed download URL.",
    scope: 'files:read',
  },
  {
    name: 'upload_file',
    title: 'Upload file',
    description:
      'Upload a local file or base64 bytes to the file browser. path reads a file the MCP server process can access, except hidden files and anything under a hidden directory; files over 100 MB are refused. Returns its id and pending ingestion state; indexing runs asynchronously. Optional projectId adds it to a project (also requires projects:write).',
    scope: 'files:write',
  },
  {
    name: 'generate_sound_effect',
    title: 'Generate sound effect',
    description:
      'Generate a sound effect from a text description. Returns the saved audio file (with a signed download URL) when the caller keeps generated audio, otherwise the audio inline.',
    scope: 'ai:generate',
  },
  {
    name: 'text_to_speech',
    title: 'Text to speech',
    description:
      'Synthesize speech from text. Returns a saved audio file with a signed download URL when available, otherwise audio inline.',
    scope: 'ai:generate',
  },
  {
    name: 'generate_image',
    title: 'Generate image',
    description:
      'Generate an image from a text prompt and wait for the render. The prompt is sent as written. The image is saved to your Files; returns the job id, the file id and a signed download URL (valid about 15 minutes).',
    scope: 'ai:generate',
  },
  {
    name: 'create_artifact',
    title: 'Create artifact',
    description:
      "Create a private artifact (diagram, chart, code, page) and return its id. There is no markdown type: put a written document in type 'html'. Pass the returned id to publish_artifact to share it.",
    scope: 'notebooks:write',
  },
  {
    name: 'publish_artifact',
    title: 'Publish artifact',
    description:
      "Publish an artifact you own to a shareable /p/... link and return its absolute URL. Republishing an artifact updates its existing page and keeps that page's visibility unless you pass one; a first publish defaults to public.",
    scope: 'artifacts:publish',
  },
  {
    name: 'bob_read_site',
    title: 'Read a site with Bob',
    description:
      "Have Bob read a website: a panel of synthetic personas reads it and reports where visitors get lost. Spends the key owner's credits and publishes the report as them, as a run started in the app does. Waits for the report, reporting progress, and returns it as Markdown with links to the in-app and published reports; fails with Bob's reason when the read fails. If Bob is still reading when waitSeconds runs out, returns the runId to pass to get_bob_report later.",
    scope: 'bob:run',
  },
  {
    name: 'bob_compare_sites',
    title: 'Compare two sites with Bob',
    description:
      "Have Bob read your site and another one side by side. Spends the key owner's credits for both reads and publishes each report as them. Waits for both, reporting progress, and returns the comparison summary as Markdown with each side's status and links, plus each side's full report when includeReports is true. If Bob is still reading when waitSeconds runs out, returns the comparisonId to pass to get_bob_comparison later.",
    scope: 'bob:run',
  },
  {
    name: 'bob_recheck',
    title: 'Re-check a Bob finding',
    description:
      'Re-scan one check from a Bob report against the live site, e.g. after a fix, and return the new reading. Costs no credits and adds the reading to the existing report beside the original; no new report is published. checkId is the id the report shows in backticks beside the check. Re-checks are rate-limited, and a refusal says how long to wait.',
    scope: 'bob:run',
  },
  {
    name: 'get_bob_report',
    title: 'Get a Bob report',
    description:
      'Fetch one Bob run by runId: its status (reading, ok or failed), its progress while reading, and once it is ok the report as Markdown with links to the in-app and published reports.',
    scope: 'bob:read',
  },
  {
    name: 'get_bob_comparison',
    title: 'Get a Bob comparison',
    description:
      "Fetch one Bob comparison by comparisonId: its status, the summary as Markdown once both sides are read, and each side's status and links. Pass a side's runId to get_bob_report for its full report.",
    scope: 'bob:read',
  },
  {
    name: 'list_bob_reports',
    title: 'List Bob reports',
    description:
      "List the key owner's recent finished Bob reports, newest first: single-site runs (kind 'run') and two-site comparisons (kind 'comparison'), each with its in-app link. Read a run with get_bob_report and its runId, and a comparison with get_bob_comparison and its comparisonId.",
    scope: 'bob:read',
  },
  {
    name: 'bob_runs_left',
    title: 'Bob runs left',
    description:
      "How many Bob runs the key owner can start now under the daily limit, when the next one frees up, and whether the account's credits cover a full read. A comparison uses two runs.",
    scope: 'bob:read',
  },
  ...RESEARCH_TOOL_META,
  ...FUNCTION_TOOL_META,
];

export const TOOL_NAMES = TOOL_META.map(t => t.name);

const KEY_SCOPES_TIMEOUT_MS = 5 * 1000;

/** Other scopes that also admit a tool's scope; must match what each route method the tool calls accepts. */
const SCOPE_ALTERNATES: Record<string, readonly string[]> = {
  'notebooks:read': ['notebooks:write'],
  'datalake:read': ['datalake:write', 'datalake:query'],
  'artifacts:publish': [ApiKeyScope.ADMIN],
  'bob:read': ['bob:run', ApiKeyScope.ADMIN],
  'bob:run': [ApiKeyScope.ADMIN],
};

/**
 * Per-tool alternates that override the scope's: get_file's route also admits ai:generate keys, list_files' does not;
 * send_message's chat and quest-poll routes both admit ai:generate; the notebook list alone also admits admin:*.
 */
const TOOL_ALTERNATES: Record<string, readonly string[]> = {
  get_file: ['ai:generate'],
  send_message: ['ai:generate'],
  list_notebooks: [...SCOPE_ALTERNATES['notebooks:read'], ApiKeyScope.ADMIN],
};

/** Tools whose calls reach a second route: the key must also hold one of these, beside the tool's own scope. */
const TOOL_ALSO_NEEDS_ONE_OF: Record<string, readonly string[]> = {
  publish_artifact: ['notebooks:read', 'notebooks:write'],
};

/** The tools registerTools put on each server, by name, so they can be taken back off the list. */
const toolHandles = new WeakMap<McpServer, Map<string, RegisteredTool>>();

/**
 * Stops listing the tools the API key's scopes do not cover, so a functions-only key sees the function tools alone.
 * When the scopes cannot be read, or the key cannot be told apart from another, every tool stays listed and each
 * route still enforces its own scope.
 */
export async function restrictToolsToKeyScopes(server: McpServer, client: B4mApiClient): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  // Axios timeouts do not cover credential loading or OAuth refresh in its interceptors.
  const stalled = new Promise<undefined>(resolve => {
    timer = setTimeout(() => resolve(undefined), KEY_SCOPES_TIMEOUT_MS);
  });
  const scopes = await Promise.race([client.getOwnKeyScopes().catch(() => undefined), stalled]).finally(() =>
    clearTimeout(timer)
  );
  if (!scopes || scopes.length === 0) return;
  const wanted = new Map(TOOL_META.map(t => [t.name, t.scope]));
  for (const [name, handle] of toolHandles.get(server) ?? []) {
    const scope = wanted.get(name);
    const alternates = TOOL_ALTERNATES[name] ?? SCOPE_ALTERNATES[scope ?? ''] ?? [];
    if (!scope) continue;
    const alsoNeeds = TOOL_ALSO_NEEDS_ONE_OF[name];
    const holdsScope = [scope, ...alternates].some(accepted => scopes.includes(accepted));
    if (!holdsScope || (alsoNeeds && !alsoNeeds.some(needed => scopes.includes(needed)))) {
      handle.disable();
    }
  }
}

const listNotebooksShape = {
  search: z.string().optional().describe('Filter notebooks by name/content'),
  limit: z.number().int().min(1).max(100).default(25).describe('Maximum notebooks to return'),
  page: z.number().int().min(1).default(1).describe('1-based page number; request the next page when hasMore is true'),
};

const notebookId = (description: string) =>
  z.string().regex(NOTEBOOK_ID_PATTERN, 'notebookId must be a 24-character hex ObjectId').describe(description);

const getNotebookShape = {
  notebookId: notebookId('The notebook (session) id'),
};

const createNotebookShape = {
  name: z.string().optional().describe('Name for the new notebook'),
  projectId: z.string().optional().describe('Project to create the notebook in'),
  dataLakeId: z
    .string()
    .optional()
    .describe("Data lake id or slug to ground the notebook in (see list_lakes); seeds the lake's retrieval defaults"),
};

const renameNotebookShape = {
  notebookId: notebookId('The notebook (session) id'),
  name: z.string().min(1).describe('The new name'),
};

const cloneNotebookShape = {
  notebookId: notebookId('The notebook (session) id to clone'),
};

const deleteNotebookShape = {
  notebookId: notebookId('The notebook (session) id to delete'),
  confirm: z.literal(true).describe('Must be true; the delete is permanent'),
};

const listProjectsShape = {
  search: z.string().optional().describe('Filter projects by name'),
  limit: z.number().int().min(1).max(100).default(25).describe('Maximum projects to return'),
  page: z.number().int().min(1).default(1).describe('1-based page number; request the next page when hasMore is true'),
};

const getProjectShape = {
  projectId: z.string().describe('The project id'),
};

const createProjectShape = {
  name: ProjectNameSchema.describe('Name for the new project; must be unique among your projects'),
  description: z.string().min(1).describe('Short description of the project'),
  sessionIds: z.array(z.string()).optional().describe('Notebook (session) ids to add to the project'),
  fileIds: z.array(z.string()).optional().describe('File ids to add to the project'),
};

const sendMessageShape = {
  message: z.string().describe('The message to send'),
  notebookId: z
    .string()
    .optional()
    .describe(
      'Notebook to send to; omit to start a new notebook (its id is returned as notebookId, pass it back to continue the thread)'
    ),
  model: z.string().optional().describe('Model id to use; defaults to the instance default'),
  systemPrompt: z
    .string()
    .max(PROMPT_TEXT_MAX)
    .optional()
    .describe('Caller-supplied system-prompt text for this message only; refines but never overrides other guidance'),
};

const searchKnowledgeBaseShape = {
  query: z.string().describe('The search query'),
  limit: z.number().int().min(1).max(100).default(10).describe('Maximum results to return'),
  minSimilarity: z.number().min(0).max(1).optional().describe('Minimum cosine similarity threshold'),
};

const listLakesShape = {
  limit: z.number().int().min(1).max(100).default(25).describe('Maximum lakes to return'),
  cursor: z.string().optional().describe('Pass back nextCursor from the previous page'),
  public_lakes: z
    .enum(['all', 'followed'])
    .optional()
    .describe('"followed" drops public lakes the caller does not follow; the server default "all" keeps them'),
};

const listFilesShape = {
  search: z.string().optional().describe('Filter files by name/content'),
  limit: z.number().int().min(1).max(100).default(25).describe('Maximum files to return'),
  page: z.number().int().min(1).default(1).describe('1-based page number; request the next page when hasMore is true'),
};

const getFileShape = {
  fileId: z.string().describe('The file id'),
};

const uploadFileShape = {
  path: z.string().min(1).optional().describe('Local path on the machine running the MCP server'),
  base64: z.string().min(1).optional().describe('Base64-encoded file bytes; use instead of path'),
  name: z.string().min(1).optional().describe('File name; defaults to the basename of path'),
  contentType: z.string().min(1).optional().describe('MIME type; otherwise inferred from the file name'),
  projectId: z.string().min(1).optional().describe('Project to add the uploaded file to; requires projects:write'),
};

// Bounds mirror `soundEffectsRequestSchema` (@bike4mind/common) and the ElevenLabs
// sound-generation limits; keep in sync with the route's parse.
const generateSoundEffectShape = {
  text: z
    .string()
    .min(1)
    .max(SOUND_EFFECTS_MAX_INPUT_CHARS)
    .describe('Text description of the sound effect to generate'),
  provider: z.enum(['elevenlabs']).default('elevenlabs').describe('Sound-generation provider'),
  durationSeconds: z
    .number()
    .min(0.5)
    .max(30)
    .optional()
    .describe('Length of the sound in seconds (0.5-30); omit to let the provider choose'),
  promptInfluence: z
    .number()
    .min(0)
    .max(1)
    .optional()
    .describe('How strictly to follow the prompt (0 = loose, 1 = strict)'),
  format: z.string().optional().describe('Provider output encoding token, e.g. mp3_44100_128'),
};

const generateImageShape = {
  prompt: z.string().min(1).describe('Text description of the image to generate'),
  model: z.string().default(ImageModels.GPT_IMAGE_2).describe('Image model id, e.g. gpt-image-2'),
  size: z.string().optional().describe("Image size as 'widthxheight', e.g. 1024x1024; omit for the model default"),
};

// A new page publishes at the user tier, where 'project' is not allowed (SCOPE_POLICY.user)
// and 'organization' would 403 every member but the owner (checkVisibility matches the org
// against the user-tier scopeId), so only the two that work there are offered.
const publishVisibilitySchema = PublishVisibilitySchema.extract(['public', 'private']);

const publishArtifactShape = {
  artifactId: z.string().min(1).describe('The artifact id'),
  visibility: publishVisibilitySchema
    .optional()
    .describe(
      "Who can open the link: 'public' (anyone) or 'private' (only you); omit to keep an existing page's visibility (a first publish is public)"
    ),
  title: z.string().min(1).max(200).optional().describe("Page title; defaults to the artifact's title"),
};

// Derived from the v1 route's strict body schema so the limits cannot drift from the server's.
const createArtifactShape = {
  type: CreateArtifactRequestSchema.shape.type.describe(
    "Artifact type: 'html' for a written document or web page, 'mermaid' for a diagram, 'recharts' for a chart, 'svg', 'react', 'python' or 'code' for source"
  ),
  title: CreateArtifactRequestSchema.shape.title.describe('Artifact title'),
  content: CreateArtifactRequestSchema.shape.content.describe(
    "The artifact's source: HTML, Mermaid, SVG, code and so on, matching type"
  ),
  description: CreateArtifactRequestSchema.shape.description.describe('Short description'),
  notebookId: notebookId('A notebook (session) you can edit, to file the artifact under').optional(),
  projectId: CreateArtifactRequestSchema.shape.project_id.describe(
    'A project you can read, to file the artifact under'
  ),
  tags: CreateArtifactRequestSchema.shape.tags.describe('Up to 20 tags'),
};

const textToSpeechShape = {
  ...ttsRequestSchema.omit({ encoding: true }).shape,
  text: ttsRequestSchema.shape.text.describe('Text to speak'),
  provider: ttsRequestSchema.shape.provider.describe(`Speech provider; defaults to ${DEFAULT_TTS_PROVIDER}`),
  preview: ttsRequestSchema.shape.preview.describe('Skip saving a copy to the file browser'),
};

// The shape Bob's routes accept for a run or comparison id, so a malformed one fails here.
const BOB_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const BOB_WAIT_DEFAULT_SECONDS = 600;
const BOB_WAIT_MAX_SECONDS = 900;

const bobId = (description: string) => z.string().regex(BOB_ID_PATTERN, 'must be a UUID').describe(description);

const bobOrganizationId = z
  .string()
  .min(1)
  .nullable()
  .optional()
  .describe(
    "Organization whose credits pay for the run: an organization id, or null for the key owner's personal account; omit for their home organization"
  );

const bobWaitSeconds = z
  .number()
  .int()
  .min(0)
  .max(BOB_WAIT_MAX_SECONDS)
  .default(BOB_WAIT_DEFAULT_SECONDS)
  .describe(
    `How long to wait for the result, in seconds (0-${BOB_WAIT_MAX_SECONDS}, default ${BOB_WAIT_DEFAULT_SECONDS}); a read takes about 1 to 5 minutes and Bob keeps reading after the wait ends`
  );

const bobReadSiteShape = {
  url: z.string().min(1).describe('The site to read, e.g. acme.io or acme.io/pricing'),
  organizationId: bobOrganizationId,
  waitSeconds: bobWaitSeconds,
};

const bobCompareSitesShape = {
  yourUrl: z.string().min(1).describe('Your site, e.g. acme.io'),
  theirUrl: z.string().min(1).describe('The site to compare yours with'),
  organizationId: bobOrganizationId,
  waitSeconds: bobWaitSeconds,
  includeReports: z.boolean().default(false).describe("Also return each side's full report as Markdown"),
};

const bobRecheckShape = {
  runId: bobId('The run the check belongs to'),
  checkId: z.string().min(1).describe('The check id, as the report shows it in backticks beside the check'),
};

const getBobReportShape = { runId: bobId('The run id') };

const getBobComparisonShape = { comparisonId: bobId('The comparison id') };

const listBobReportsShape = {
  limit: z.number().int().min(1).max(100).optional().describe('Maximum reports to return; the server caps the list'),
};

const bobRunsLeftShape = {
  organizationId: bobOrganizationId.describe(
    "Account whose credits to check: an organization id, or null for the key owner's personal account; omit for their home organization"
  ),
};

function notebookSummary(n: RawNotebook) {
  return {
    id: n.id,
    name: n.name,
    model: n.lastUsedModel ?? undefined,
    createdAt: n.createdAt ?? n.firstCreated,
    updatedAt: n.updatedAt ?? n.lastUpdated,
  };
}

function projectSummary(p: RawProject) {
  return { id: p.id, name: p.name, createdAt: p.createdAt };
}

function lakeSummary(l: RawDataLake) {
  return {
    id: l.id,
    name: l.name,
    slug: l.slug,
    description: l.description ?? undefined,
    builtIn: l.built_in,
    status: l.status,
    fileCount: l.file_count,
    canManage: l.can_manage,
    accessReason: l.access_reason,
    ...(l.is_followed === undefined ? {} : { isFollowed: l.is_followed }),
  };
}

export async function listNotebooks(client: B4mApiClient, args: { search?: string; limit: number; page?: number }) {
  const { data, hasMore } = await client.listNotebooks(args);
  return { notebooks: data.map(notebookSummary), hasMore };
}

export async function getNotebook(client: B4mApiClient, args: { notebookId: string }) {
  return client.getNotebook(args.notebookId);
}

export async function createNotebook(
  client: B4mApiClient,
  args: { name?: string; projectId?: string; dataLakeId?: string }
) {
  // POST /api/v1/sessions hard-requires a name; default to the web app's
  // convention when the caller omits one so a nameless create still succeeds.
  return client.createNotebook({ ...args, name: args.name ?? 'New Notebook' });
}

export async function renameNotebook(client: B4mApiClient, args: { notebookId: string; name: string }) {
  return notebookSummary(await client.renameNotebook(args.notebookId, args.name));
}

export async function cloneNotebook(client: B4mApiClient, args: { notebookId: string }) {
  return notebookSummary(await client.cloneNotebook(args.notebookId));
}

export async function deleteNotebook(client: B4mApiClient, args: { notebookId: string; confirm?: boolean }) {
  // The MCP input schema already rejects anything but `true`; this guards direct callers.
  if (args.confirm !== true) {
    throw new Error('delete_notebook requires confirm: true');
  }
  const { newLastNotebookId } = await client.deleteNotebook(args.notebookId);
  return { deleted: true, notebookId: args.notebookId, newLastNotebookId };
}

export async function listProjects(client: B4mApiClient, args: { search?: string; limit: number; page?: number }) {
  const { data, hasMore } = await client.listProjects(args);
  return { projects: data.map(projectSummary), hasMore };
}

export async function getProject(client: B4mApiClient, args: { projectId: string }) {
  return client.getProject(args.projectId);
}

export async function createProject(
  client: B4mApiClient,
  args: { name: string; description: string; sessionIds?: string[]; fileIds?: string[] }
) {
  return projectSummary(await client.createProject(args));
}

/**
 * Queue a chat turn and poll its quest to completion. A failed (`type: 'error'`) or stopped turn
 * throws, so the tool reports `isError`; a cancelled call makes a best-effort stop of its quest.
 */
export async function sendMessage(
  client: B4mApiClient,
  args: { message: string; notebookId?: string; model?: string; systemPrompt?: string },
  { intervalMs = CHAT_POLL_INTERVAL_MS, timeoutMs = CHAT_POLL_TIMEOUT_MS, ...poll }: PollOptions = {}
) {
  const ack = await client.sendChat(args);
  const questId = ack.id;
  const sessionId = args.notebookId ?? ack.sessionId;
  const ref = questRef(questId, sessionId);
  let quest: QuestResponse;
  try {
    quest = await pollQuest(
      client,
      { questId, ref, task: 'chat completion', scope: 'ai:chat', isFinished: isSettled },
      { ...poll, timeoutMs, interval: elapsedMs => chatPollInterval(elapsedMs, intervalMs) }
    );
  } catch (err) {
    // Only a cancel stops the turn: after a timeout or poll failure it may still finish and be read later.
    if (poll.signal?.aborted && sessionId) {
      await client
        .stopReply(sessionId, questId)
        .catch(stopErr =>
          logger.warn(
            `mcp: stopping the cancelled turn failed (${ref}): ${stopErr instanceof Error ? stopErr.message : String(stopErr)}`
          )
        );
    }
    throw err;
  }

  const reply = replyText(quest);
  if (quest.status === 'stopped') {
    throw new Error(`chat completion was stopped (${ref})${reply ? `: ${reply}` : ''}`);
  }
  if (quest.type === 'error') {
    const code = quest.errorCode ? `${quest.errorCode}: ` : '';
    throw new Error(`${code}${reply || 'chat completion failed'} (${ref})`);
  }

  const notebookId = sessionId ?? quest.sessionId;
  // Drop `metadata`: it can carry `fullContext` passage text that would bloat the MCP client's context.
  const citables = (quest.promptMeta?.citables ?? []).map(c => ({
    id: c.id,
    type: c.type,
    title: c.title,
    url: c.url,
    description: c.description,
  }));

  return { notebookId, questId, reply, model: ack.model, citables };
}

export async function searchKnowledgeBase(
  client: B4mApiClient,
  args: { query: string; limit: number; minSimilarity?: number }
) {
  const results = await client.searchKnowledgeBase(args);
  return { results };
}

export async function listLakes(
  client: B4mApiClient,
  args: { limit: number; cursor?: string; public_lakes?: 'all' | 'followed' }
) {
  const { data, nextCursor } = await client.listDataLakes(args);
  return { lakes: data.map(lakeSummary), nextCursor };
}

export async function listFiles(client: B4mApiClient, args: { search?: string; limit: number; page?: number }) {
  const { data, hasMore } = await client.listFiles(args);
  return { files: data, hasMore };
}

export async function getFile(client: B4mApiClient, args: { fileId: string }) {
  return client.getFile(args.fileId);
}

// Local memory guard; the server still enforces its own admin MaxFileSize.
const UPLOAD_FILE_MAX_BYTES = 100 * 1024 * 1024;

export async function uploadFile(
  client: B4mApiClient,
  args: { path?: string; base64?: string; name?: string; contentType?: string; projectId?: string }
) {
  if (Boolean(args.path) === Boolean(args.base64)) throw new Error('Provide exactly one of path or base64');
  const fileName = args.name ?? (args.path ? basename(args.path) : undefined);
  if (!fileName || fileName === '.' || fileName === '..') throw new Error('A file name is required');
  const tooLarge = () => new Error(`File exceeds the ${UPLOAD_FILE_MAX_BYTES / (1024 * 1024)} MB upload limit`);
  let bytes: Buffer;
  if (args.path) {
    const target = await realpath(args.path);
    const isHidden = (p: string) => p.split(sep).some(seg => seg.startsWith('.') && seg !== '.' && seg !== '..');
    // Checked before and after symlinks so neither a dot-path nor a link into one is read.
    if (isHidden(resolve(args.path)) || isHidden(target)) {
      throw new Error(`${args.path} is a hidden file or inside a hidden directory; upload_file does not read those`);
    }
    // A FIFO must not block open before the same-handle regular-file check can reject it.
    const file = await open(target, constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      const info = await file.stat();
      if (!info.isFile()) throw new Error(`${args.path} is not a regular file`);
      if (info.size > UPLOAD_FILE_MAX_BYTES) throw tooLarge();
      bytes = await file.readFile();
      if (bytes.length > UPLOAD_FILE_MAX_BYTES) throw tooLarge();
    } finally {
      await file.close();
    }
  } else {
    let b64 = args.base64!.replace(/\s/g, '').replace(/-/g, '+').replace(/_/g, '/');
    if (b64.length % 4 === 2 || b64.length % 4 === 3) b64 += '='.repeat(4 - (b64.length % 4));
    if (b64.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(b64)) {
      throw new Error('File bytes must be nonempty and valid base64');
    }
    const padding = b64.endsWith('==') ? 2 : b64.endsWith('=') ? 1 : 0;
    if ((b64.length / 4) * 3 - padding > UPLOAD_FILE_MAX_BYTES) throw tooLarge();
    bytes = Buffer.from(b64, 'base64');
  }
  if (!bytes.length) throw new Error('File bytes must be nonempty and valid base64');
  // Same resolution as the presign route, which refuses an unsupported type; keeping the PUT's
  // type equal to the stored record keeps the S3 object consistent with it.
  const resolved = resolveSupportedMimeType(fileName, args.contentType);
  if (!resolved.supported) {
    throw new Error(
      `Unsupported file type for ${fileName}` +
        (fileName.includes('.') ? '' : '; pass contentType for a name without an extension')
    );
  }
  const mimeType = resolved.mimeType;
  if (args.projectId) {
    // A failed lookup must not block the upload; the project route still enforces the scope.
    const scopes = await client.getOwnKeyScopes().catch(() => undefined);
    if (scopes && !scopes.includes(ApiKeyScope.WRITE_PROJECTS)) {
      throw new Error('projectId requires an API key with the projects:write scope');
    }
  }
  const response = await client.requestFileUpload({ fileName, fileSize: bytes.length, mimeType });
  const upload = response.files[0];
  if (!upload?.fileId || !upload.url) throw new Error('File upload request returned no upload URL');
  const fileId = upload.fileId;
  try {
    await client.uploadFileBytes(upload.url, bytes, mimeType);
  } catch (err) {
    await client.deleteFile(fileId).catch(() => {});
    throw new Error(`Upload for file ${fileId} failed: ${mapApiError(err, client.baseURL, 'files:write')}`);
  }
  try {
    if (args.projectId) await client.attachFileToProject(fileId, args.projectId);
  } catch (err) {
    throw new Error(
      `File ${fileId} was uploaded but association failed: ${mapApiError(err, client.baseURL, 'projects:write')}`
    );
  }
  return { fileId, ingestionState: 'pending' as const };
}

export async function generateSoundEffect(
  client: B4mApiClient,
  args: { text: string; provider: string; durationSeconds?: number; promptInfluence?: number; format?: string }
): Promise<CallToolResult> {
  const response = await client.generateSoundEffect(args);
  return generatedAudioResult(response, { provider: args.provider });
}

export interface PollOptions<T = QuestResponse> {
  intervalMs?: number;
  timeoutMs?: number;
  sleep?: (ms: number) => Promise<void>;
  /** Aborts the poll when the MCP client cancels the call. */
  signal?: AbortSignal;
  /**
   * Called after each non-terminal poll with what it read (absent when that poll failed), so the
   * tool can keep the client's request alive and report how far the work has got.
   */
  onProgress?: (elapsedMs: number, latest?: T) => Promise<void> | void;
  /** Named in poll-failure messages, e.g. an unreachable server. */
  baseURL?: string;
}

const IMAGE_POLL_INTERVAL_MS = 2000;
// Renders typically finish well under a minute; the cap only stops a wedged job from
// holding the tool call open indefinitely.
const IMAGE_POLL_TIMEOUT_MS = 5 * 60 * 1000;
const CHAT_POLL_INTERVAL_MS = 2000;
// Most replies land inside the fast window. Past it the poll slows down, because the quest GET
// counts against the key's per-minute limit (only the daily one exempts it) and a few long turns
// polled in parallel at 2s would 429 the key's next /api/chat POST.
const CHAT_POLL_FAST_WINDOW_MS = 30 * 1000;
const CHAT_POLL_SLOW_INTERVAL_MS = 5000;
// A turn with tool rounds or a slow reasoning model can run for minutes, so this cap sits well
// above the image one; it too only stops a wedged quest from holding the call open.
const CHAT_POLL_TIMEOUT_MS = 15 * 60 * 1000;
// The quest is already queued and billed, so a transient poll failure (5xx, 429, network)
// must not abandon it; only a run of them does.
const MAX_CONSECUTIVE_POLL_FAILURES = 3;

const defaultSleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

const chatPollInterval = (elapsedMs: number, intervalMs: number) =>
  elapsedMs < CHAT_POLL_FAST_WINDOW_MS ? intervalMs : Math.max(intervalMs, CHAT_POLL_SLOW_INTERVAL_MS);

/**
 * Only a cancel stops the job. A running one refuses with a 409 and finishes, which is expected; any other failure
 * leaves a job running that the caller aborted, so it is logged.
 */
async function cancelImageJobAfterAbort(client: B4mApiClient, jobId: string, ref: string): Promise<void> {
  try {
    await client.cancelImageJob(jobId);
  } catch (err) {
    if (err instanceof B4mApiError && err.status === 409) return;
    logger.warn(
      `mcp: cancelling the aborted image job failed (${ref}): ${err instanceof Error ? err.message : String(err)}`
    );
  }
}

// A failed dispatch (ChatCompletionInvoke) writes `type: 'error'` without touching `status`, which
// stays 'running', so the type check is what ends the poll on it.
const isSettled = (q: QuestResponse) => q.status === 'done' || q.status === 'stopped' || q.type === 'error';

// Derived here rather than read from the poll's `reply` because older servers return the stored
// scalar, which can be a stale rapid-reply prefix of the streamed slots.
const replyText = (q: QuestResponse) => questReplyText(q, joinReplySlots) ?? '';

const questRef = (questId: string, notebookId?: string) =>
  `quest ${questId}${notebookId ? `, notebook ${notebookId}` : ''}`;

const isRateLimited = (err: unknown) => apiErrorStatus(err) === 429;

const isPermanentApiError = (err: unknown) => {
  const status = apiErrorStatus(err);
  return status === 401 || status === 403 || status === 404;
};

interface QuestPoll {
  questId: string;
  /** Identifies the quest in error messages, so the caller can find the turn afterwards. */
  ref: string;
  /** What the quest is doing, e.g. "image generation"; names it in a timeout message. */
  task: string;
  /** API-key scope named in a poll failure's permission hint. */
  scope: string;
  isFinished: (q: QuestResponse) => boolean;
}

type PollTiming<T> = Omit<PollOptions<T>, 'intervalMs'> & {
  interval: (elapsedMs: number) => number;
  timeoutMs: number;
};

interface PollTarget<T> {
  read: () => Promise<T>;
  /** Identifies the work in error messages, so the caller can find it afterwards. */
  ref: string;
  /** What the work is, e.g. "image generation"; names it in a poll-failure message. */
  task: string;
  isFinished: (value: T) => boolean;
  /** The message a poll failure reports, before the ref is appended. */
  describeError: (err: unknown) => string;
}

/** `finished: false` is a timeout, carrying the last value read when any poll succeeded. */
type PollOutcome<T> = { finished: true; value: T } | { finished: false; latest?: T };

/** Poll `read` until `isFinished`, the timeout, a permanent poll failure, or an abort. */
async function pollUntil<T>(
  { read, ref, task, isFinished, describeError }: PollTarget<T>,
  { interval, timeoutMs, sleep = defaultSleep, signal, onProgress }: PollTiming<T>
): Promise<PollOutcome<T>> {
  const started = Date.now();
  let failures = 0;
  let retryAfterMs = 0;
  let latest: T | undefined;
  for (;;) {
    signal?.throwIfAborted();
    let value: T | undefined;
    try {
      value = await read();
      latest = value;
      failures = 0;
      if (isFinished(value)) return { finished: true, value };
    } catch (err) {
      // The per-minute key limit is shared with other calls, so a 429 says nothing about the work.
      if (isRateLimited(err)) {
        retryAfterMs = (apiErrorRetryAfterSeconds(err) ?? 0) * 1000;
      } else {
        failures += 1;
        if (isPermanentApiError(err) || failures >= MAX_CONSECUTIVE_POLL_FAILURES) {
          throw new Error(`${describeError(err)} (${ref}; the ${task} may still complete)`);
        }
      }
    }
    const elapsed = Date.now() - started;
    if (elapsed >= timeoutMs) return { finished: false, latest };
    // A cancel can land while the read is in flight; report nothing for a request the client dropped.
    signal?.throwIfAborted();
    try {
      await onProgress?.(elapsed, value);
    } catch (err) {
      // Progress is advisory: a lost notification must not fail work that is still running.
      logger.warn(`mcp: progress notification failed (${ref}): ${err instanceof Error ? err.message : String(err)}`);
    }
    const intervalMs = interval(elapsed);
    await sleep(Math.min(Math.max(intervalMs, retryAfterMs), Math.max(timeoutMs - elapsed, intervalMs)));
    retryAfterMs = 0;
  }
}

/** Poll a queued quest until `isFinished`, the timeout, a permanent poll failure, or an abort. */
async function pollQuest(
  client: B4mApiClient,
  { questId, ref, task, scope, isFinished }: QuestPoll,
  { baseURL = '', ...timing }: PollTiming<QuestResponse>
): Promise<QuestResponse> {
  const outcome = await pollUntil(
    {
      read: () => client.getQuest(questId),
      ref,
      task,
      isFinished,
      describeError: err => mapApiError(err, baseURL, scope),
    },
    timing
  );
  if (!outcome.finished) {
    throw new Error(`${task} did not finish within ${Math.round(timing.timeoutMs / 1000)}s (${ref})`);
  }
  return outcome.value;
}

const TERMINAL_IMAGE_FAILURES = new Set(['failed', 'blocked', 'cancelled']);

// A succeeded job whose saved file is still being scanned has no url yet, so keep polling past it.
const isImageJobSettled = (job: PublicImageJob) =>
  TERMINAL_IMAGE_FAILURES.has(job.state) || (job.state === 'succeeded' && job.output?.availability !== 'pending_scan');

/**
 * Create an image job and poll it to completion. The image lands in the user's Files, so the
 * handle is the job id plus the file id and a short-lived signed URL.
 */
export async function generateImage(
  client: B4mApiClient,
  args: Parameters<B4mApiClient['createImageJob']>[0],
  {
    intervalMs = IMAGE_POLL_INTERVAL_MS,
    timeoutMs = IMAGE_POLL_TIMEOUT_MS,
    baseURL = '',
    ...poll
  }: PollOptions<PublicImageJob> = {}
) {
  const created = await client.createImageJob(args, randomUUID());
  const ref = `image job ${created.id}`;
  let outcome: Awaited<ReturnType<typeof pollUntil<PublicImageJob>>>;
  try {
    outcome = await pollUntil(
      {
        read: () => client.getImageJob(created.id),
        ref,
        task: 'image generation',
        isFinished: isImageJobSettled,
        describeError: err => mapApiError(err, baseURL, 'ai:generate'),
      },
      { ...poll, timeoutMs, interval: () => intervalMs }
    );
  } catch (err) {
    if (poll.signal?.aborted) await cancelImageJobAfterAbort(client, created.id, ref);
    throw err;
  }
  if (!outcome.finished) {
    throw new Error(`image generation did not finish within ${Math.round(timeoutMs / 1000)}s (${ref})`);
  }

  const job = outcome.value;
  if (TERMINAL_IMAGE_FAILURES.has(job.state)) {
    const code = job.error?.code ? `${job.error.code}: ` : '';
    throw new Error(`${code}${job.error?.message || `image generation ${job.state}`} (${ref})`);
  }
  const output = job.output;
  if (!output || output.availability !== 'ready' || !output.url) {
    throw new Error(`image generation finished but the image is not available to download (${ref})`);
  }

  return {
    jobId: job.id,
    model: job.model,
    fileId: output.file_id,
    url: output.url,
    contentType: output.content_type,
  };
}

const PUBLISH_INDEX_PATH = 'index.html';
const PUBLISH_INDEX_MIME = 'text/html';
const PUBLISH_TITLE_MAX = 200;
const PUBLISH_FALLBACK_TITLE = 'Shared artifact';
const PUBLISH_DEFAULT_VISIBILITY = 'public';
const SLUG_TITLE_MAX = 48;
const SLUG_ARTIFACT_HASH_LENGTH = 8;
const SLUG_DISCRIMINATOR_LENGTH = 6;

function slugify(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, SLUG_TITLE_MAX)
    .replace(/-+$/, '');
}

/**
 * Stable per artifact, so republishing updates the same page in place. Artifact
 * ids all share an `artifact_` prefix, so the suffix hashes the whole id rather
 * than taking a prefix of it.
 */
function artifactSlug(title: string, artifactId: string): string {
  const hash = createHash('sha256').update(artifactId).digest('hex').slice(0, SLUG_ARTIFACT_HASH_LENGTH);
  return `${slugify(title) || 'artifact'}-${hash}`;
}

/** The artifact-content doc carries the body as `content`; anything else has none to publish. */
function artifactContentText(content: unknown): string | undefined {
  if (!content || typeof content !== 'object') return undefined;
  const text = (content as Record<string, unknown>).content;
  return typeof text === 'string' && text.trim() ? text : undefined;
}

/**
 * Open the draft, retrying once under a discriminated slug when the derived slug
 * already belongs to another publisher (the same fallback the web Share flow uses).
 */
async function openPublishDraft(client: B4mApiClient, request: UploadUrlRequest): Promise<UploadUrlResponse> {
  try {
    return await client.requestPublishUpload(request);
  } catch (err) {
    if (apiErrorCode(err) !== SLUG_OWNED_BY_OTHER) throw err;
    const discriminator = randomUUID().replace(/-/g, '').slice(0, SLUG_DISCRIMINATOR_LENGTH);
    return client.requestPublishUpload({ ...request, slug: `${request.slug}-${discriminator}` });
  }
}

export async function createArtifact(client: B4mApiClient, args: CreateArtifactArgs) {
  return client.createArtifact(args);
}

/**
 * Publish an artifact: upload its RAW content and let finalize render it
 * (source.artifactType), so the page matches an in-app publish byte for byte with
 * no CLI-side renderer. An artifact the caller already published (from the app or
 * here) is republished in place at its existing tier/scope/slug, as the in-app
 * update flow does; otherwise it becomes a new user-tier page.
 */
export async function publishArtifact(
  client: B4mApiClient,
  args: { artifactId: string; visibility?: z.infer<typeof publishVisibilitySchema>; title?: string }
) {
  const { artifact, content } = await client.getArtifact(args.artifactId);
  const body = artifactContentText(content);
  if (!body) throw new Error(`artifact ${artifact.id} has no content to publish`);
  const artifactType = ArtifactTypeSchema.safeParse(artifact.type);
  if (!artifactType.success)
    throw new Error(`artifact ${artifact.id} has an unsupported type (${String(artifact.type)})`);

  const storedTitle = typeof artifact.title === 'string' ? artifact.title : '';
  const title = (args.title ?? storedTitle).trim().slice(0, PUBLISH_TITLE_MAX) || PUBLISH_FALLBACK_TITLE;
  const existing = await client.findPublishedArtifact(artifact.id);
  // A reader without a grant gets no userId; they can only republish a page they already own.
  const ownerScope = existing?.scopeId ?? artifact.userId;
  if (typeof ownerScope !== 'string') throw new Error(`artifact ${artifact.id} can only be published by its owner`);
  const request: UploadUrlRequest = {
    tier: existing?.tier ?? 'user',
    scopeId: ownerScope,
    slug: existing?.slug ?? artifactSlug(title, artifact.id),
    title,
    visibility: args.visibility ?? existing?.visibility ?? PUBLISH_DEFAULT_VISIBILITY,
    ...(existing?.description !== undefined && { description: existing.description }),
    ...(existing?.commentPolicy !== undefined && { commentPolicy: existing.commentPolicy }),
    source: { kind: 'bundle', artifactId: artifact.id, artifactType: artifactType.data },
    files: [{ path: PUBLISH_INDEX_PATH, size: Buffer.byteLength(body), mimeType: PUBLISH_INDEX_MIME }],
  };
  // The existing slug is the caller's own, so a collision there is a real error, not a retry.
  const draft = existing ? await client.requestPublishUpload(request) : await openPublishDraft(client, request);

  const upload = draft.uploadUrls.find(u => u.path === PUBLISH_INDEX_PATH);
  if (!upload) throw new Error(`publish draft ${draft.draftId} returned no upload URL for ${PUBLISH_INDEX_PATH}`);
  await client.uploadPublishDraftFile(upload, body, PUBLISH_INDEX_MIME);

  const published = await client.finalizePublish(draft.draftId);
  return {
    publicId: published.publicId,
    url: new URL(published.url, client.baseURL).toString(),
    visibility: published.visibility,
  };
}

export function toResult(value: unknown): CallToolResult {
  const structuredContent =
    value && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : { result: value };
  return {
    content: [{ type: 'text', text: JSON.stringify(value, null, 2) }],
    structuredContent,
  };
}

export function errorResult(message: string): CallToolResult {
  return { content: [{ type: 'text', text: message }], isError: true };
}

/**
 * Render a generated-audio response as an MCP result, shared by every audio tool.
 * Oversized audio is reported by its signed URL; a saved copy with a usable URL is
 * reported as a file (like get_file) with no inline bytes. Otherwise the audio rides
 * inline as an `audio` block so a billed result is never lost, with any saved copy
 * still named by id and a skipped save explained. The route forwards the signed URL
 * it minted at upload, so no getFile re-fetch is needed (that fails closed until
 * the async moderation scan runs).
 */
function generatedAudioResult(
  response: GeneratedAudioResponse,
  endpointMetadata: Record<string, unknown>
): CallToolResult {
  const metadata = { ...endpointMetadata, contentType: response.contentType };
  const saveSkippedReason = response.saveSkippedReason ? { saveSkippedReason: response.saveSkippedReason } : {};
  const file = response.fabFileId
    ? {
        id: response.fabFileId,
        ...(response.fileName ? { fileName: response.fileName } : {}),
        ...(response.fileUrl ? { fileUrl: response.fileUrl } : {}),
      }
    : undefined;

  if (response.delivery === 'url') {
    return toResult({
      ...metadata,
      byteLength: response.bytes,
      url: response.url,
      saved: response.saved === true,
      ...(response.saved && file ? { file } : {}),
      ...saveSkippedReason,
    });
  }

  const byteLength = Buffer.from(response.audio, 'base64').length;
  if (response.saved && file && file.fileUrl) {
    return toResult({ ...metadata, byteLength, saved: true, file });
  }

  const inlineMetadata =
    response.saved && file
      ? { ...metadata, byteLength, saved: true, file }
      : { ...metadata, byteLength, saved: false, ...saveSkippedReason };
  return inlineAudioResult(inlineMetadata, response.audio, response.contentType);
}

/**
 * Metadata as JSON text plus the audio as an MCP `audio` block. The base64 stays
 * out of structuredContent so a potentially large payload is not duplicated.
 */
function inlineAudioResult(meta: Record<string, unknown>, audioBase64: string, mimeType: string): CallToolResult {
  return {
    content: [
      { type: 'text', text: JSON.stringify(meta, null, 2) },
      { type: 'audio', data: audioBase64, mimeType },
    ],
    structuredContent: meta,
  };
}

export async function textToSpeech(client: B4mApiClient, args: Omit<TTSRequest, 'encoding'>): Promise<CallToolResult> {
  const response = await client.synthesizeSpeech(args);
  if (response.kind === 'saved-too-large') {
    // A server predating the oversized-audio URL offload answers 413, leaving the
    // FabFile as the only way back to the audio; it is reported even without a
    // signed URL so the agent can still name the file.
    const { provider, fabFileId, fileUrl } = response.data;
    return toResult({
      saved: true,
      provider,
      ...(response.fallbackFrom ? { fallbackFrom: response.fallbackFrom } : {}),
      file: { id: fabFileId, ...(fileUrl ? { fileUrl } : {}) },
    });
  }

  const result = response.data;
  return generatedAudioResult(result, {
    provider: result.provider ?? args.provider ?? DEFAULT_TTS_PROVIDER,
    ...(result.fallbackFrom ? { fallbackFrom: result.fallbackFrom } : {}),
    format: result.format,
  });
}

/** The slice of a tool call's request context a progress reporter needs. */
interface ProgressContext {
  _meta?: { progressToken?: string | number };
  sendNotification: (notification: ServerNotification) => Promise<void>;
}

/**
 * Turn a poll's progress callback into MCP `notifications/progress`, or nothing when the client
 * sent no progressToken. Progress counts elapsed seconds, so it rises on every poll, and that lets a
 * client that resets its request timeout on progress wait out slow work.
 */
function progressReporter<T>(
  { _meta, sendNotification }: ProgressContext,
  describe: (latest?: T) => string
): PollOptions<T>['onProgress'] {
  const progressToken = _meta?.progressToken;
  if (progressToken === undefined) return undefined;
  return (elapsedMs, latest) =>
    sendNotification({
      method: 'notifications/progress',
      params: { progressToken, progress: Math.floor(elapsedMs / 1000), message: describe(latest) },
    });
}

// Partial text is persisted only every few seconds while a turn streams, so this is a coarse
// "still producing" signal rather than a live count.
function chatProgress(quest?: QuestResponse): string {
  if (quest?.status !== 'running') return 'waiting for the reply to start';
  const characters = replyText(quest).length;
  return characters > 0 ? `generating reply (${characters} characters so far)` : 'generating reply';
}

interface BobCount {
  done: number;
  total: number;
}

/**
 * Bob's own done/total count goes in the progress message, not in `progress`: a count can stay flat
 * for a while, and MCP needs `progress` to rise on every notification (see {@link progressReporter}).
 */
function bobProgressMessage(what: string, count: BobCount | null | undefined): string {
  return count && count.total > 0 ? `${what} (${count.done} of ${count.total})` : what;
}

function bobComparisonCount(comparison: BobAgentComparison): BobCount | null {
  const counts = [comparison.you?.progress, comparison.them?.progress].filter((c): c is BobCount => !!c);
  if (counts.length === 0) return null;
  return counts.reduce((sum, c) => ({ done: sum.done + c.done, total: sum.total + c.total }));
}

type BobPollOptions<T> = Omit<PollOptions<T>, 'timeoutMs' | 'baseURL'>;

/** send_message's cadence (fast for the first 30s, then slower), bounded by the caller's wait. */
function bobPollTiming<T>(
  { intervalMs = CHAT_POLL_INTERVAL_MS, ...poll }: BobPollOptions<T>,
  waitSeconds: number
): PollTiming<T> {
  return { ...poll, timeoutMs: waitSeconds * 1000, interval: elapsedMs => chatPollInterval(elapsedMs, intervalMs) };
}

/** Bob's views carry app paths; a link is the API base URL plus one. */
const bobLink = (baseURL: string, path: string | null | undefined) =>
  path ? `${baseURL.replace(/\/+$/, '')}${path}` : null;

function bobRunSummary(run: BobAgentRun, baseURL: string) {
  return {
    runId: run.runId,
    url: run.url,
    status: run.status,
    progress: run.progress ?? null,
    createdAt: run.createdAt,
    settledAt: run.settledAt ?? null,
    error: run.error ?? null,
    scanOnly: run.scanOnly ?? null,
    appUrl: bobLink(baseURL, run.appPath),
    publishedUrl: bobLink(baseURL, run.publishedPath),
    visibility: run.visibility ?? null,
  };
}

function bobComparisonSummary(comparison: BobAgentComparison, baseURL: string) {
  return {
    comparisonId: comparison.comparisonId,
    status: comparison.status,
    you: comparison.you && bobRunSummary(comparison.you, baseURL),
    them: comparison.them && bobRunSummary(comparison.them, baseURL),
    appUrl: bobLink(baseURL, comparison.appPath),
  };
}

/**
 * The summary as JSON (and as structuredContent), then each Markdown document as a text block of its
 * own. The documents stay out of structuredContent so a long report is not sent twice, as the audio
 * tools keep their bytes out.
 */
function bobResult(summary: Record<string, unknown>, documents: (string | null | undefined)[]): CallToolResult {
  const result = toResult(summary);
  for (const text of documents) if (text) result.content.push({ type: 'text', text });
  return result;
}

function bobComparisonResult(comparison: BobAgentComparison, baseURL: string, includeReports: boolean): CallToolResult {
  const reports = includeReports
    ? [comparison.you, comparison.them].map(
        side => side?.reportMarkdown && `Report for ${side.url}:\n\n${side.reportMarkdown}`
      )
    : [];
  return bobResult(bobComparisonSummary(comparison, baseURL), [comparison.summaryMarkdown, ...reports]);
}

const bobStillReading = (waitSeconds: number, readBack: string) =>
  `Bob is still reading after ${waitSeconds}s and carries on without this call; use ${readBack} later.`;

/**
 * Start a Bob read of one site and poll it until it settles or `waitSeconds` passes. A refusal or a
 * failed read throws, so the tool reports isError in Bob's words. A read still going at the deadline
 * is not an error: the result carries the runId to read it back with.
 */
export async function bobReadSite(
  client: B4mApiClient,
  args: { url: string; organizationId?: BobOrganizationId; waitSeconds: number },
  poll: BobPollOptions<BobAgentRun> = {}
): Promise<CallToolResult> {
  const runId = randomUUID();
  await client.startBobRun({ url: args.url, runId, organizationId: args.organizationId });
  const ref = `run ${runId}`;
  const outcome = await pollUntil(
    {
      read: () => client.getBobRun(runId),
      ref,
      task: 'site read',
      isFinished: run => run.status !== 'reading',
      describeError: err => mapBobApiError(err, client.baseURL, 'bob:run'),
    },
    bobPollTiming(poll, args.waitSeconds)
  );
  if (!outcome.finished) {
    const summary = outcome.latest
      ? bobRunSummary(outcome.latest, client.baseURL)
      : { runId, url: args.url, status: 'reading' };
    return toResult({ ...summary, note: bobStillReading(args.waitSeconds, 'get_bob_report with this runId') });
  }
  const run = outcome.value;
  if (run.status === 'failed') {
    throw new Error(`Bob could not read ${run.url}: ${run.error || 'the read failed'} (${ref})`);
  }
  return bobResult(bobRunSummary(run, client.baseURL), [run.reportMarkdown]);
}

/** {@link bobReadSite} for two sites started as one comparison; fails only when neither side could be read. */
export async function bobCompareSites(
  client: B4mApiClient,
  args: {
    yourUrl: string;
    theirUrl: string;
    organizationId?: BobOrganizationId;
    waitSeconds: number;
    includeReports?: boolean;
  },
  poll: BobPollOptions<BobAgentComparison> = {}
): Promise<CallToolResult> {
  const comparisonId = randomUUID();
  const you = { url: args.yourUrl, runId: randomUUID() };
  const them = { url: args.theirUrl, runId: randomUUID() };
  await client.startBobComparison({ comparisonId, you, them, organizationId: args.organizationId });
  const ref = `comparison ${comparisonId}`;
  const outcome = await pollUntil(
    {
      read: () => client.getBobComparison(comparisonId),
      ref,
      task: 'comparison',
      isFinished: comparison => comparison.status !== 'reading',
      describeError: err => mapBobApiError(err, client.baseURL, 'bob:run'),
    },
    bobPollTiming(poll, args.waitSeconds)
  );
  if (!outcome.finished) {
    const summary = outcome.latest
      ? bobComparisonSummary(outcome.latest, client.baseURL)
      : { comparisonId, status: 'reading', you, them };
    return toResult({
      ...summary,
      note: bobStillReading(args.waitSeconds, 'get_bob_comparison with this comparisonId'),
    });
  }
  const comparison = outcome.value;
  if (comparison.status === 'failed') {
    const reasons = [comparison.you, comparison.them]
      .map(side => (side ? `${side.url}: ${side.error || 'the read failed'}` : 'one side has no run'))
      .join('; ');
    throw new Error(`Bob could not read either site: ${reasons} (${ref})`);
  }
  return bobComparisonResult(comparison, client.baseURL, args.includeReports === true);
}

export async function bobRecheck(client: B4mApiClient, args: { runId: string; checkId: string }) {
  return toResult({ runId: args.runId, recheck: await client.recheckBob(args) });
}

export async function getBobReport(client: B4mApiClient, args: { runId: string }) {
  const run = await client.getBobRun(args.runId);
  return bobResult(bobRunSummary(run, client.baseURL), [run.reportMarkdown]);
}

export async function getBobComparison(client: B4mApiClient, args: { comparisonId: string }) {
  return bobComparisonResult(await client.getBobComparison(args.comparisonId), client.baseURL, false);
}

/** A recent-list row in compact form, with the in-app link its kind opens at. */
function bobReportRow(row: BobRecentRow, baseURL: string) {
  if (row.kind === 'comparison') {
    const { comparisonId, you, them } = row;
    const appUrl = bobLink(baseURL, `/bob?compare=${encodeURIComponent(comparisonId)}`);
    return { kind: 'comparison' as const, comparisonId, you, them, createdAt: row.createdAt ?? null, appUrl };
  }
  const appUrl = bobLink(baseURL, `/bob?run=${encodeURIComponent(row.runId)}`);
  return { kind: 'run' as const, runId: row.runId, url: row.url, createdAt: row.createdAt ?? null, appUrl };
}

export async function listBobReports(client: B4mApiClient, args: { limit?: number }) {
  const rows = await client.listBobReports(args.limit);
  return toResult({ reports: rows.map(row => bobReportRow(row, client.baseURL)) });
}

export async function bobRunsLeft(client: B4mApiClient, args: { organizationId?: BobOrganizationId }) {
  return toResult(await client.getBobQuota(args.organizationId));
}

/**
 * Register the Bike4Mind MCP tools on `server`. Each handler is wrapped so an
 * API failure becomes a structured `isError` result carrying a friendly message
 * (see {@link mapApiError}) rather than throwing across the transport.
 */
export function registerTools(mcpServer: McpServer, client: B4mApiClient): void {
  const handles = new Map<string, RegisteredTool>();
  toolHandles.set(mcpServer, handles);
  const server = new Proxy(mcpServer, {
    get(target, prop) {
      if (prop === 'registerTool') {
        return (name: string, ...rest: unknown[]) => {
          const handle = (target.registerTool as (...args: unknown[]) => RegisteredTool)(name, ...rest);
          handles.set(name, handle);
          return handle;
        };
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  const baseURL = client.baseURL;
  const meta = (name: string) => TOOL_META.find(t => t.name === name)!;

  const run = async (scope: string, fn: () => Promise<unknown>): Promise<CallToolResult> => {
    try {
      return toResult(await fn());
    } catch (err) {
      return errorResult(mapApiError(err, baseURL, scope));
    }
  };

  server.registerTool(
    'list_notebooks',
    {
      title: meta('list_notebooks').title,
      description: meta('list_notebooks').description,
      inputSchema: listNotebooksShape,
    },
    args => run('notebooks:read', () => listNotebooks(client, args))
  );

  server.registerTool(
    'get_notebook',
    { title: meta('get_notebook').title, description: meta('get_notebook').description, inputSchema: getNotebookShape },
    args => run('notebooks:read', () => getNotebook(client, args))
  );

  server.registerTool(
    'create_notebook',
    {
      title: meta('create_notebook').title,
      description: meta('create_notebook').description,
      inputSchema: createNotebookShape,
    },
    args => run('notebooks:write', () => createNotebook(client, args))
  );

  server.registerTool(
    'rename_notebook',
    {
      title: meta('rename_notebook').title,
      description: meta('rename_notebook').description,
      inputSchema: renameNotebookShape,
    },
    args => run('notebooks:write', () => renameNotebook(client, args))
  );

  server.registerTool(
    'clone_notebook',
    {
      title: meta('clone_notebook').title,
      description: meta('clone_notebook').description,
      inputSchema: cloneNotebookShape,
    },
    args => run('notebooks:write', () => cloneNotebook(client, args))
  );

  server.registerTool(
    'delete_notebook',
    {
      title: meta('delete_notebook').title,
      description: meta('delete_notebook').description,
      inputSchema: deleteNotebookShape,
    },
    args => run('notebooks:write', () => deleteNotebook(client, args))
  );

  server.registerTool(
    'list_projects',
    {
      title: meta('list_projects').title,
      description: meta('list_projects').description,
      inputSchema: listProjectsShape,
    },
    args => run('projects:read', () => listProjects(client, args))
  );

  server.registerTool(
    'get_project',
    { title: meta('get_project').title, description: meta('get_project').description, inputSchema: getProjectShape },
    args => run('projects:read', () => getProject(client, args))
  );

  server.registerTool(
    'create_project',
    {
      title: meta('create_project').title,
      description: meta('create_project').description,
      inputSchema: createProjectShape,
    },
    args => run('projects:write', () => createProject(client, args))
  );

  server.registerTool(
    'send_message',
    { title: meta('send_message').title, description: meta('send_message').description, inputSchema: sendMessageShape },
    (args, extra) =>
      run('ai:chat', () =>
        sendMessage(client, args, { signal: extra.signal, baseURL, onProgress: progressReporter(extra, chatProgress) })
      )
  );

  server.registerTool(
    'search_knowledge_base',
    {
      title: meta('search_knowledge_base').title,
      description: meta('search_knowledge_base').description,
      inputSchema: searchKnowledgeBaseShape,
    },
    args => run('notebooks:read', () => searchKnowledgeBase(client, args))
  );

  server.registerTool(
    'list_lakes',
    { title: meta('list_lakes').title, description: meta('list_lakes').description, inputSchema: listLakesShape },
    args => run('datalake:read', () => listLakes(client, args))
  );
  registerLakeFollowTools(server, client, run);

  server.registerTool(
    'list_files',
    { title: meta('list_files').title, description: meta('list_files').description, inputSchema: listFilesShape },
    args => run('files:read', () => listFiles(client, args))
  );

  server.registerTool(
    'get_file',
    { title: meta('get_file').title, description: meta('get_file').description, inputSchema: getFileShape },
    args => run('files:read', () => getFile(client, args))
  );

  server.registerTool(
    'upload_file',
    { title: meta('upload_file').title, description: meta('upload_file').description, inputSchema: uploadFileShape },
    args => run('files:write', () => uploadFile(client, args))
  );

  server.registerTool(
    'generate_sound_effect',
    {
      title: meta('generate_sound_effect').title,
      description: meta('generate_sound_effect').description,
      inputSchema: generateSoundEffectShape,
    },
    async args => {
      try {
        return await generateSoundEffect(client, args);
      } catch (err) {
        return errorResult(mapApiError(err, baseURL, 'ai:generate'));
      }
    }
  );

  server.registerTool(
    'text_to_speech',
    {
      title: meta('text_to_speech').title,
      description: meta('text_to_speech').description,
      inputSchema: textToSpeechShape,
    },
    async args => {
      try {
        return await textToSpeech(client, args);
      } catch (err) {
        return errorResult(mapApiError(err, baseURL, 'ai:generate'));
      }
    }
  );

  server.registerTool(
    'generate_image',
    {
      title: meta('generate_image').title,
      description: meta('generate_image').description,
      inputSchema: generateImageShape,
    },
    (args, extra) =>
      run('ai:generate', () =>
        generateImage(client, args, {
          signal: extra.signal,
          baseURL,
          onProgress: progressReporter(extra, () => 'rendering image'),
        })
      )
  );

  server.registerTool(
    'create_artifact',
    {
      title: meta('create_artifact').title,
      description: meta('create_artifact').description,
      inputSchema: createArtifactShape,
    },
    args => run('notebooks:write', () => createArtifact(client, args))
  );

  server.registerTool(
    'publish_artifact',
    {
      title: meta('publish_artifact').title,
      description: meta('publish_artifact').description,
      inputSchema: publishArtifactShape,
    },
    args => run('artifacts:publish', () => publishArtifact(client, args))
  );

  // Bob's routes enforce their scopes, so these map errors with mapBobApiError.
  const runBob = async (scope: string, fn: () => Promise<CallToolResult>): Promise<CallToolResult> => {
    try {
      return await fn();
    } catch (err) {
      return errorResult(mapBobApiError(err, baseURL, scope));
    }
  };

  server.registerTool(
    'bob_read_site',
    {
      title: meta('bob_read_site').title,
      description: meta('bob_read_site').description,
      inputSchema: bobReadSiteShape,
    },
    (args, extra) =>
      runBob('bob:run', () =>
        bobReadSite(client, args, {
          signal: extra.signal,
          onProgress: progressReporter(extra, (run?: BobAgentRun) =>
            bobProgressMessage(`reading ${args.url}`, run?.progress)
          ),
        })
      )
  );

  server.registerTool(
    'bob_compare_sites',
    {
      title: meta('bob_compare_sites').title,
      description: meta('bob_compare_sites').description,
      inputSchema: bobCompareSitesShape,
    },
    (args, extra) =>
      runBob('bob:run', () =>
        bobCompareSites(client, args, {
          signal: extra.signal,
          onProgress: progressReporter(extra, (comparison?: BobAgentComparison) =>
            bobProgressMessage('reading both sites', comparison && bobComparisonCount(comparison))
          ),
        })
      )
  );

  server.registerTool(
    'bob_recheck',
    { title: meta('bob_recheck').title, description: meta('bob_recheck').description, inputSchema: bobRecheckShape },
    args => runBob('bob:run', () => bobRecheck(client, args))
  );

  server.registerTool(
    'get_bob_report',
    {
      title: meta('get_bob_report').title,
      description: meta('get_bob_report').description,
      inputSchema: getBobReportShape,
    },
    args => runBob('bob:read', () => getBobReport(client, args))
  );

  server.registerTool(
    'get_bob_comparison',
    {
      title: meta('get_bob_comparison').title,
      description: meta('get_bob_comparison').description,
      inputSchema: getBobComparisonShape,
    },
    args => runBob('bob:read', () => getBobComparison(client, args))
  );

  server.registerTool(
    'list_bob_reports',
    {
      title: meta('list_bob_reports').title,
      description: meta('list_bob_reports').description,
      inputSchema: listBobReportsShape,
    },
    args => runBob('bob:read', () => listBobReports(client, args))
  );

  server.registerTool(
    'bob_runs_left',
    {
      title: meta('bob_runs_left').title,
      description: meta('bob_runs_left').description,
      inputSchema: bobRunsLeftShape,
    },
    args => runBob('bob:read', () => bobRunsLeft(client, args))
  );

  registerResearchTools(server, client, run);
  registerFunctionTools(server, client);
}
