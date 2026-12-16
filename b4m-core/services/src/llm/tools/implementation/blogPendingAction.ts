import type { IPendingAction, IUserDocument } from '@bike4mind/common';
import type { ToolContext } from '../base/types';
import { guardedFetch } from './webfetch/guardedFetch';
import { resolveBlogApiKey } from './blogIntegration';

/**
 * Whether this turn can show a confirm card someone can click: a logged-in web chat turn. API key,
 * Slack, agent and other internal runs fall back to drafts only.
 */
export function canAskBlogConfirm(context: ToolContext): boolean {
  return context.authOrigin === 'session' && !!context.requestConfirmation && !context.slackDestination;
}

const BLOG_EDIT_FIELDS = ['title', 'content', 'summary', 'tags', 'publishedAt'] as const;

/**
 * Runs a confirmed blog_publish or blog_edit card (see resolveMcpPendingAction in apps/client). The
 * PUT body is rebuilt from an allowlist, and the blog URL and key are read from the user now, never
 * from the stored params.
 */
export async function runBlogPendingAction(
  user: IUserDocument,
  action: Pick<IPendingAction, 'tool' | 'params'>
): Promise<{ message: string; url?: string }> {
  if (!user?.blogIntegration) {
    throw new Error('Blog integration not configured');
  }
  const { params, tool } = action;
  const postId = params.postId;
  if (typeof postId !== 'string' || !postId) {
    throw new Error('Missing blog post id');
  }

  const body: Record<string, unknown> = {};
  if (tool === 'blog_publish') {
    body.status = 'published';
  } else if (tool === 'blog_edit') {
    for (const field of BLOG_EDIT_FIELDS) {
      if (params[field] !== undefined) body[field] = params[field];
    }
    if (params.status === 'draft' || params.status === 'published') body.status = params.status;
  } else {
    throw new Error(`Not a blog action: ${tool}`);
  }

  const { baseUrl } = user.blogIntegration;
  const apiKey = resolveBlogApiKey(user.blogIntegration.apiKey);
  // SSRF-guarded: baseUrl is user-supplied.
  const response = await guardedFetch(`${baseUrl}/api/posts/${encodeURIComponent(postId)}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', 'X-API-Key': apiKey },
    body: JSON.stringify(body),
  });
  if (!response.ok) {
    throw new Error(`Failed to update blog post: ${response.status}`);
  }

  if (tool === 'blog_publish') {
    const title = typeof params.title === 'string' ? params.title : 'Blog post';
    return { message: `Published "${title}"`, url: `${baseUrl}/blog/post/${encodeURIComponent(postId)}` };
  }
  return { message: 'Blog post updated' };
}
