import { ResourceTemplate, type McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { ErrorCode, McpError, type CallToolResult, type Resource } from '@modelcontextprotocol/sdk/types.js';
import type { ToolContext } from '../../context';
import { isPublicId } from '../../ids';
import { UNTRUSTED_NOTE } from '../../results';
import type { Tool } from '../../tool';
import { listLiveArtifactComments } from './comments';
import { getLiveArtifact } from './getPage';

export const LIVE_ARTIFACT_URI_TEMPLATE = 'b4m://live-artifact/{publicId}';
export const LIVE_ARTIFACT_COMMENTS_URI_TEMPLATE = 'b4m://live-artifact/{publicId}/comments';
const LISTED_PAGES = 20;

interface LiveArtifactResource {
  name: string;
  title: string;
  description: string;
  uriTemplate: string;
  /** Registered only when the caller can see this tool, whose handler serves the read. */
  tool: Tool;
  args: (publicId: string) => Record<string, unknown>;
  uri: (publicId: string) => string;
}

const RESOURCES: readonly LiveArtifactResource[] = [
  {
    name: 'live-artifact',
    title: 'Live Artifact',
    description: 'One of your pages, as get_live_artifact returns it without source.',
    uriTemplate: LIVE_ARTIFACT_URI_TEMPLATE,
    tool: getLiveArtifact,
    args: page => ({ page, include_source: false }),
    uri: id => `b4m://live-artifact/${id}`,
  },
  {
    name: 'live-artifact-comments',
    title: 'Live Artifact comments',
    description: 'The first 100 comments on one of your pages, as list_live_artifact_comments returns them.',
    uriTemplate: LIVE_ARTIFACT_COMMENTS_URI_TEMPLATE,
    tool: listLiveArtifactComments,
    args: page => ({ page, limit: 100 }),
    uri: id => `b4m://live-artifact/${id}/comments`,
  },
];

/** The caller's most recent pages, or none when the list fails: listing must never break resources/list. */
async function recentPages(ctx: ToolContext): Promise<{ public_id: string; title: string }[]> {
  try {
    const res = await ctx.transport.call('listPublishedPages', { query: { limit: LISTED_PAGES } });
    if (res.status !== 200) return [];
    return ((res.json as { data?: { public_id: string; title: string }[] }).data ?? []).filter(p =>
      isPublicId(p.public_id)
    );
  } catch {
    return [];
  }
}

const errorText = (r: CallToolResult) =>
  r.content.flatMap(c => (c.type === 'text' ? [c.text] : [])).join('\n') || 'The read failed.';

/** Registers the Live Artifact resource templates whose backing tool `visible` holds. */
export function registerLiveArtifactResources(server: McpServer, ctx: ToolContext, visible: ReadonlySet<string>): void {
  for (const def of RESOURCES.filter(r => visible.has(r.tool.name))) {
    server.registerResource(
      def.name,
      new ResourceTemplate(def.uriTemplate, {
        list: async () => ({
          resources: (await recentPages(ctx)).map((p): Resource => ({
            uri: def.uri(p.public_id),
            name: `${def.title}: ${p.title}`,
            mimeType: 'application/json',
          })),
        }),
      }),
      { title: def.title, description: def.description, mimeType: 'application/json' },
      async (uri, { publicId }) => {
        if (!isPublicId(publicId)) throw new McpError(ErrorCode.InvalidParams, 'Not a valid public id.');
        const result = await def.tool.handler(def.args(publicId), ctx);
        if (result.isError) throw new McpError(ErrorCode.InvalidRequest, errorText(result));
        const body = { note: UNTRUSTED_NOTE, ...(result.structuredContent?.result as object) };
        return { contents: [{ uri: uri.href, mimeType: 'application/json', text: JSON.stringify(body, null, 2) }] };
      }
    );
  }
}
