import { PublicLakeScopeSchema } from '@bike4mind/common';
import { z } from 'zod';
import { unexpectedStatus } from '../../rateLimit';
import { CURSOR_HINT, envelope, fail, ok, paginationInput, UNTRUSTED_NOTE } from '../../results';
import { defineTool } from '../../tool';

const lakeSchema = z.object({
  id: z.string(),
  slug: z.string(),
  untrusted_name: z.string(),
  untrusted_description: z.string().nullable(),
  access_reason: z
    .string()
    .describe('Why this key reaches the lake: owner, manager, organization, shared, tag, followed or public.'),
  organization_id: z.string().nullable(),
  is_public: z.boolean(),
  built_in: z.boolean(),
  status: z.string().describe('Only active lakes can be searched.'),
  file_count: z.number(),
  can_manage: z.boolean().describe('The caller can change the lake, e.g. its research config.'),
  is_followed: z.boolean().optional().describe('For a public lake: whether the caller follows it.'),
});

interface UpstreamLake {
  id?: unknown;
  slug?: unknown;
  name?: unknown;
  description?: unknown;
  access_reason?: unknown;
  organization_id?: unknown;
  is_public?: unknown;
  built_in?: unknown;
  status?: unknown;
  file_count?: unknown;
  can_manage?: unknown;
  is_followed?: unknown;
}

const strOrNull = (v: unknown) => (typeof v === 'string' ? v : null);

export const listLakes = defineTool({
  name: 'list_lakes',
  title: 'List data lakes',
  description:
    'Lists the data lakes this key can reach, with how it reaches each and whether it is public. Use an id or ' +
    'slug with search_lakes. ' +
    `Paginated. ${UNTRUSTED_NOTE}`,
  toolset: 'lakes',
  // The rest of DATA_LAKE_READ_API_KEY_SCOPES, which listDataLakes accepts.
  scope: 'datalake:read',
  stdioAlternateScopes: ['datalake:write', 'datalake:query'],
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  inputSchema: {
    ...paginationInput,
    public_lakes: PublicLakeScopeSchema.optional().describe(
      '`followed` drops public lakes the caller does not follow. Default `all`.'
    ),
  },
  outputSchema: envelope(z.object({ lakes: z.array(lakeSchema), next_cursor: z.string().nullable() })),
  async handler({ limit, cursor, public_lakes }, ctx) {
    const res = await ctx.transport.call('listDataLakes', { query: { limit, cursor, public_lakes } });
    if (res.status === 422) return fail(CURSOR_HINT);
    if (res.status === 403)
      return fail('Listing lakes was refused: the key needs datalake:read, or Data Lakes are off on this deployment.');
    if (res.status !== 200) return fail(unexpectedStatus(res, 'Listing lakes'));
    const body = (res.json ?? {}) as { data?: UpstreamLake[]; next_cursor?: unknown };
    const lakes = (body.data ?? []).map(l => ({
      id: String(l.id ?? ''),
      slug: String(l.slug ?? ''),
      untrusted_name: String(l.name ?? ''),
      untrusted_description: strOrNull(l.description),
      access_reason: String(l.access_reason ?? ''),
      organization_id: strOrNull(l.organization_id),
      is_public: l.is_public === true,
      built_in: l.built_in === true,
      status: String(l.status ?? ''),
      file_count: typeof l.file_count === 'number' ? l.file_count : 0,
      can_manage: l.can_manage === true,
      ...(typeof l.is_followed === 'boolean' ? { is_followed: l.is_followed } : {}),
    }));
    return ok({ lakes, next_cursor: typeof body.next_cursor === 'string' ? body.next_cursor : null });
  },
});
