import { ToolDefinition } from '../../base/types';
import { IUserDocument } from '@bike4mind/common';
import { guardedFetch } from '../webfetch/guardedFetch';
import { resolveBlogApiKey } from '../blogIntegration';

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

async function publishToBlog(user: IUserDocument, params: BlogPublishParams): Promise<string> {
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
    // Chat can only save drafts; the user publishes from the preview or their blog.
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

  const draftUrl = `${baseUrl}/blog/post/${data.post.postId}`;

  return `Blog post "${params.title}" saved as a draft. It is not published yet: the user can publish it from their blog.\n\nURL: ${draftUrl}\n\nPost ID: ${data.post.postId}`;
}

export const blogPublishTool: ToolDefinition = {
  name: 'blog_publish',
  implementation: context => ({
    toolFn: async value => {
      const params = value as BlogPublishParams;
      return publishToBlog(context.user, params);
    },
    toolSchema: {
      name: 'blog_publish',
      description:
        "Saves exact, pre-formatted text to the user's blog as a DRAFT. It never publishes; the user publishes the draft from their blog. ONLY use when the user provides the exact title and content to save. For normal requests like 'publish to my blog' or 'blog this conversation', use the blog_draft tool instead, which shows a preview the user can publish with one click.",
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
