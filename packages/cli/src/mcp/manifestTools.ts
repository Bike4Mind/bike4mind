import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { mapApiError, type B4mApiClient } from './b4mApiClient.js';
import { errorResult, toResult } from './tools.js';
import { logger } from '../utils/Logger.js';

const MANIFEST_TIMEOUT_MS = 5 * 1000;

const NAME_PATTERN = /^[a-z][a-z0-9_]{2,63}$/;
const PARAM_NAME_PATTERN = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
// A path from the server is sent with the caller's credential, so it must stay on this server's overlay routes.
const PATH_PATTERN = /^\/api\/premium-[a-z0-9][a-z0-9-]*\/[A-Za-z0-9._~/{}-]*$/;

const paramSchema = z.looseObject({
  name: z.string().regex(PARAM_NAME_PATTERN),
  type: z.enum(['string', 'number', 'boolean', 'enum', 'object']),
  enum: z.array(z.string()).min(1).optional(),
  description: z.string(),
  required: z.boolean(),
  in: z.enum(['path', 'query', 'body']),
});

const entrySchema = z.looseObject({
  name: z.string().regex(NAME_PATTERN),
  title: z.string(),
  description: z.string(),
  method: z.enum(['GET', 'POST', 'PATCH']),
  path: z
    .string()
    .regex(PATH_PATTERN)
    .refine(path => !path.includes('..')),
  requiredScopes: z.array(z.string()).min(1),
  params: z.array(paramSchema),
});

const manifestSchema = z.looseObject({ tools: z.array(entrySchema) });

type ManifestEntry = z.infer<typeof entrySchema>;
type ManifestParam = z.infer<typeof paramSchema>;

function paramType(param: ManifestParam): z.ZodType {
  switch (param.type) {
    case 'number':
      return z.number();
    case 'boolean':
      return z.boolean();
    case 'object':
      return z.record(z.string(), z.unknown());
    case 'enum': {
      const [first, ...rest] = param.enum ?? [];
      return first === undefined ? z.string() : z.enum([first, ...rest]);
    }
    default:
      return z.string();
  }
}

function inputShape(params: ManifestParam[]) {
  return Object.fromEntries(
    params.map(param => {
      const described = paramType(param).describe(param.description);
      return [param.name, param.required ? described : described.optional()];
    })
  );
}

function buildRequest(entry: ManifestEntry, args: Record<string, unknown>) {
  const query: Record<string, unknown> = {};
  const body: Record<string, unknown> = {};
  let path = entry.path;
  for (const param of entry.params) {
    const value = args[param.name];
    if (param.in === 'path') {
      path = path.replace(`{${param.name}}`, encodeURIComponent(String(value)));
    } else if (value !== undefined) {
      (param.in === 'query' ? query : body)[param.name] = value;
    }
  }
  return entry.method === 'GET' ? { path, query } : { path, query, body };
}

async function discover(client: B4mApiClient): Promise<ManifestEntry[]> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    // Axios timeouts do not cover credential loading or OAuth refresh in its interceptors.
    const raw = await Promise.race([
      client.getToolManifest(),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error('tool manifest discovery timed out')), MANIFEST_TIMEOUT_MS);
      }),
    ]);
    return manifestSchema.parse(raw).tools;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Register the tools the server advertises for this caller at GET /api/mcp/tools. Stdio only, for the
 * same reason as registerSolverTools. Any failure (an older server without the route, a refusal, a
 * timeout, a malformed answer) registers nothing and leaves the session's other tools untouched.
 */
export async function registerManifestTools(server: McpServer, client: B4mApiClient): Promise<void> {
  let entries: ManifestEntry[];
  try {
    entries = await discover(client);
  } catch (err) {
    logger.debug(`mcp: manifest tools not offered: ${mapApiError(err, client.baseURL)}`);
    return;
  }

  for (const entry of entries) {
    const scopes = entry.requiredScopes.join(' or ');
    try {
      server.registerTool(
        entry.name,
        { title: entry.title, description: entry.description, inputSchema: inputShape(entry.params) },
        async (args: Record<string, unknown>) => {
          try {
            const { path, query, body } = buildRequest(entry, args);
            return toResult(await client.callManifestRoute(entry.method, path, { query, body }));
          } catch (err) {
            return errorResult(mapApiError(err, client.baseURL, scopes));
          }
        }
      );
    } catch (err) {
      logger.debug(`mcp: manifest tool "${entry.name}" skipped: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}
