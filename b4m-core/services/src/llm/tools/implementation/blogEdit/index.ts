import { ToolContext, ToolDefinition } from '../../base/types';
import { IUserDocument } from '@bike4mind/common';
import { canAskBlogConfirm, runBlogPendingAction } from '../blogPendingAction';

interface BlogEditParams {
  postId: string;
  title?: string;
  content?: string;
  summary?: string;
  tags?: string[];
  status?: 'draft' | 'published';
  publishedAt?: number; // Unix timestamp in milliseconds
}

async function editBlogPost(context: ToolContext, params: BlogEditParams): Promise<string> {
  const user: IUserDocument = context.user;
  // Check user's blog integration settings

  if (!user?.blogIntegration) {
    throw new Error(
      'Blog integration not configured. Please add your blog API key in Settings → Integrations → Blog Publishing.'
    );
  }

  if (params.status !== undefined && params.status !== 'draft' && params.status !== 'published') {
    throw new Error('blog_edit status must be "draft" or "published".');
  }

  const { postId, title, content, summary, tags, status, publishedAt } = params;
  const changes = Object.fromEntries(
    Object.entries({ title, content, summary, tags, status, publishedAt }).filter(([, v]) => v !== undefined)
  );
  if (Object.keys(changes).length === 0) {
    throw new Error('blog_edit needs at least one field to change.');
  }

  // A bare unpublish only hides the post, so it runs at once. We cannot tell whether a post is live,
  // so every other change (including text sent along with an unpublish) waits for the user's click.
  if (status === 'draft' && Object.keys(changes).length === 1) {
    await runBlogPendingAction(user, { tool: 'blog_edit', params: { postId, status: 'draft' } });
    return `Blog post unpublished. It is now a draft (Post ID: ${postId}).`;
  }

  if (!canAskBlogConfirm(context)) {
    throw new Error(
      'This change needs the user to click Update, which this run cannot show. Ask the user to make it from Bike4Mind chat in the app or in their blog.'
    );
  }
  try {
    await context.requestConfirmation!({ tool: 'blog_edit', params: { postId, ...changes }, ts: Date.now() });
  } catch (error) {
    context.logger.warn('[blog_edit] Could not show the update card', {
      error: error instanceof Error ? error.message : String(error),
    });
    return 'Nothing changed. The Update card could not be shown; ask the user to try again.';
  }
  return 'Nothing changed yet. An "Update this blog post?" card is shown below; the change happens only if the user clicks Update.';
}

export const blogEditTool: ToolDefinition = {
  name: 'blog_edit',
  implementation: context => ({
    toolFn: async value => {
      const params = value as BlogEditParams;
      return editBlogPost(context, params);
    },
    toolSchema: {
      name: 'blog_edit',
      description:
        "EDITING STEP: Edits an existing blog post on the user's configured blog. Use this when the user asks to edit, update, or change a post, publish or unpublish it, or modify any post fields. Only provide the fields that need to be edited. Unpublishing (status draft with no other field) happens at once; every other change waits for the user to click Update on a card in the app chat.",
      parameters: {
        type: 'object',
        properties: {
          postId: {
            type: 'string',
            description: 'The unique ID of the post to edit (e.g., 67204c06-9c61-4b3c-bf93-d6ea4c5ec84c)',
          },
          title: {
            type: 'string',
            description: 'Optional new title for the post',
          },
          content: {
            type: 'string',
            description: 'Optional new content in markdown format',
          },
          summary: {
            type: 'string',
            description: 'Optional new summary or excerpt',
          },
          tags: {
            type: 'array',
            items: { type: 'string' },
            description: 'Optional new array of tags/categories',
          },
          status: {
            type: 'string',
            description:
              'Optional: "draft" unpublishes or hides the post right away. "published" makes it live once the user clicks Update.',
            enum: ['draft', 'published'],
          },
          publishedAt: {
            type: 'number',
            description:
              'Optional publish date as Unix timestamp in milliseconds. Use this when the user wants to change the post\'s publish date. Example: new Date("2025-01-15").getTime() = 1736899200000. This affects the post\'s display date and sorting order.',
          },
        },
        required: ['postId'],
      },
    },
  }),
};
