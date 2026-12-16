import { ToolContext, ToolDefinition } from '../../base/types';
import { IUserDocument } from '@bike4mind/common';
import { guardedFetch } from '../webfetch/guardedFetch';
import { resolveBlogApiKey } from '../blogIntegration';
import { canAskBlogConfirm } from '../blogPendingAction';

interface BlogPublishParams {
  title: string;
  content: string;
  summary?: string;
  tags?: string[];
}

interface BlogPublishResponse {
  post: {
    postId: string;
    title: string;
    status: string;
    createdAt: number;
    updatedAt: number;
  };
}

async function publishToBlog(context: ToolContext, params: BlogPublishParams): Promise<string> {
  const user: IUserDocument = context.user;
  // Check user's blog integration settings

  if (!user?.blogIntegration) {
    throw new Error(
      'Blog integration not configured. Please add your blog API key in Settings → Integrations → Blog Publishing.'
    );
  }

  const { baseUrl, defaultAuthor, defaultTags } = user.blogIntegration;
  const apiKey = resolveBlogApiKey(user.blogIntegration.apiKey);

  // Prepare request body
  const requestBody = {
    title: params.title,
    content: params.content,
    summary: params.summary,
    tags: params.tags || defaultTags || [],
    // Always a draft first; it goes live only from a Publish click (the card below, the preview or the blog).
    status: 'draft',
    author: defaultAuthor || user.name || 'Unknown',
  };

  // Make HTTP POST request to blog API (SSRF-guarded: baseUrl is user-supplied)
  const response = await guardedFetch(`${baseUrl}/api/posts`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-API-Key': apiKey,
    },
    body: JSON.stringify(requestBody),
  });

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(`Failed to save blog draft: ${response.status} ${response.statusText}. ${errorText}`);
  }

  const data: BlogPublishResponse = await response.json();
  const postId = data.post.postId;

  if (canAskBlogConfirm(context)) {
    try {
      await context.requestConfirmation!({
        tool: 'blog_publish',
        params: {
          postId,
          title: params.title,
          // One past the card's 500-character cap, so the card can tell the text was cut.
          preview: params.content.slice(0, 501),
          tags: requestBody.tags,
        },
        ts: Date.now(),
      });
      return `Blog post "${params.title}" saved as a draft (Post ID: ${postId}). A "Publish this post?" card is shown below. It goes live only if the user clicks Publish; Cancel keeps it as a draft.`;
    } catch (error) {
      context.logger.warn('[blog_publish] Could not show the publish card', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  return `Blog post "${params.title}" saved as a draft. It is not published yet: the user can publish it from their blog.\n\nPost ID: ${postId}`;
}

export const blogPublishTool: ToolDefinition = {
  name: 'blog_publish',
  implementation: context => ({
    toolFn: async value => {
      const params = value as BlogPublishParams;
      return publishToBlog(context, params);
    },
    toolSchema: {
      name: 'blog_publish',
      description:
        "Saves exact, pre-formatted text to the user's blog as a DRAFT. In the app chat it then shows the user a Publish button; the post goes live only if they click it. Elsewhere the user publishes the draft from their blog. ONLY use when the user provides the exact title and content to save. For normal requests like 'publish to my blog' or 'blog this conversation', use the blog_draft tool instead, which shows a preview the user can publish with one click.",
      parameters: {
        type: 'object',
        properties: {
          title: {
            type: 'string',
            description: 'The title of the blog post',
          },
          content: {
            type: 'string',
            description: 'The main content of the blog post in markdown format',
          },
          summary: {
            type: 'string',
            description: 'Optional summary or excerpt of the blog post',
          },
          tags: {
            type: 'array',
            items: { type: 'string' },
            description: 'Optional array of tags/categories for the post',
          },
        },
        required: ['title', 'content'],
      },
    },
  }),
};
