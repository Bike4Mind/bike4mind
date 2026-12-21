import type { CallToolResult } from '@modelcontextprotocol/server';
import type { ToolContext } from '../../context';
import { isPublicId } from '../../ids';
import { defineResource, type Resource, type ResourceEntry } from '../../resource';
import { UNTRUSTED_NOTE } from '../../results';
import type { Tool } from '../../tool';
import { listLiveArtifactComments } from './comments';
import { getLiveArtifact } from './getPage';
import { PUBLISH_SCOPE } from './shared';

export const LIVE_ARTIFACT_URI_TEMPLATE = 'b4m://live-artifact/{publicId}';
export const LIVE_ARTIFACT_COMMENTS_URI_TEMPLATE = 'b4m://live-artifact/{publicId}/comments';
const LISTED_PAGES = 20;

const pageUri = (id: string) => `b4m://live-artifact/${id}`;
const commentsUri = (id: string) => `b4m://live-artifact/${id}/comments`;

const errorText = (r: CallToolResult) =>
  r.content.flatMap(c => (c.type === 'text' ? [c.text] : [])).join('\n') || 'The read failed.';

/** Serves a read through the tool's own handler, so the resource and the tool cannot drift apart. */
function readVia(tool: Tool, args: (publicId: string) => Record<string, unknown>): Resource['read'] {
  return async (uri, { publicId }, ctx) => {
    if (!isPublicId(publicId)) throw new Error('Not a valid public id: expected b4m://live-artifact/<public id>.');
    const result = await tool.handler(args(publicId), ctx);
    if (result.isError) throw new Error(errorText(result));
    const body = { note: UNTRUSTED_NOTE, ...(result.structuredContent as { result?: object } | undefined)?.result };
    return { contents: [{ uri: uri.href, mimeType: 'application/json', text: JSON.stringify(body, null, 2) }] };
  };
}

/**
 * Lists both URIs for each of the caller's recent pages, so one resources/list makes one page-list call; the comments
 * template therefore has no list of its own. Empty on failure: listing must never break resources/list.
 */
async function listRecentPages(ctx: ToolContext): Promise<ResourceEntry[]> {
  try {
    const res = await ctx.transport.call('listPublishedPages', { query: { limit: LISTED_PAGES } });
    if (res.status !== 200) return [];
    const pages = ((res.json as { data?: { public_id: string; title: string }[] }).data ?? []).filter(p =>
      isPublicId(p.public_id)
    );
    return pages.flatMap(p => [
      { uri: pageUri(p.public_id), name: `Live Artifact: ${p.title}` },
      { uri: commentsUri(p.public_id), name: `Live Artifact comments: ${p.title}` },
    ]);
  } catch {
    return [];
  }
}

export const liveArtifactResource = defineResource({
  name: 'live_artifact',
  title: 'Live Artifact',
  description: 'One of your pages, as get_live_artifact returns it without source.',
  uriTemplate: LIVE_ARTIFACT_URI_TEMPLATE,
  mimeType: 'application/json',
  toolset: 'live_artifacts',
  scope: PUBLISH_SCOPE,
  list: listRecentPages,
  read: readVia(getLiveArtifact, page => ({ page, include_source: false })),
});

export const liveArtifactCommentsResource = defineResource({
  name: 'live_artifact_comments',
  title: 'Live Artifact comments',
  description: 'The first 100 comments on one of your pages, as list_live_artifact_comments returns them.',
  uriTemplate: LIVE_ARTIFACT_COMMENTS_URI_TEMPLATE,
  mimeType: 'application/json',
  toolset: 'live_artifacts',
  scope: PUBLISH_SCOPE,
  read: readVia(listLiveArtifactComments, page => ({ page, limit: 100 })),
});
