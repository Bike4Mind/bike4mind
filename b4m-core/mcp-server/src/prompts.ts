import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import {
  ErrorCode,
  GetPromptRequestSchema,
  ListPromptsRequestSchema,
  McpError,
  type GetPromptResult,
  type Prompt,
} from '@modelcontextprotocol/sdk/types.js';
import type { ToolContext } from './context';
import { selectTools } from './register';

/** Prompts served by someone else (the CLI's Briefcase prompts), listed ahead of the package's own. */
export interface UpstreamPrompts {
  list(): Promise<Prompt[]>;
  get(name: string, args: Record<string, string> | undefined): Promise<GetPromptResult>;
}

interface StaticPrompt {
  prompt: Prompt;
  /** Listed only when the caller can see this tool. */
  needsTool: string;
  get(args: Record<string, string> | undefined): GetPromptResult;
}

const PUBLISH_PROMPT: StaticPrompt = {
  needsTool: 'publish_live_artifact',
  prompt: {
    name: 'publish-live-artifact',
    title: 'Publish a Live Artifact',
    description: 'Publish or republish a Bike4Mind Live Artifact: private first, widened on purpose, then verified.',
    arguments: [
      { name: 'page', description: 'The page to republish (its /p/ URL or public id). Omit for a new page.' },
    ],
  },
  get: args => {
    const target = args?.page
      ? `Republish the existing page ${args.page}; pass it as \`page\`.`
      : 'Publish a new page unless the user names an existing one.';
    return {
      description: 'Publish a Live Artifact',
      messages: [
        {
          role: 'user',
          content: {
            type: 'text',
            text: [
              `${target} Read b4m://docs/publish-rules first.`,
              '1. Choose one source for publish_live_artifact: `files` for a few small files, `edits` for a small change ' +
                'to a published page, `artifact_id` for a chat artifact, or stage_live_artifact_upload then ' +
                '`staged_upload_id` for a large bundle.',
              '2. Publish private (the default). Do not pick a wider visibility unless the user asked for it.',
              '3. To widen, call update_live_artifact. If it answers needs_confirmation, give the user the confirm_url ' +
                'and wait with wait_for_job; nothing changes until they approve.',
              '4. For later changes prefer `edits`: unchanged files are kept, not resent.',
              '5. Check that the result says verified: true, and give the user the page URL.',
            ].join('\n'),
          },
        },
      ],
    };
  },
};

const STATIC_PROMPTS: readonly StaticPrompt[] = [PUBLISH_PROMPT];

/**
 * Claims `prompts/list` and `prompts/get` on `server.server`: upstream prompts first, then the package's own that
 * `ctx` may see, deduped by name (upstream wins). Call before connecting the server.
 */
export function registerBike4MindPrompts(
  server: McpServer,
  ctx: Pick<ToolContext, 'toolsets' | 'scopes'>,
  options: { upstream?: UpstreamPrompts } = {}
): void {
  const visible = new Set(selectTools(ctx).map(t => t.name));
  const own = STATIC_PROMPTS.filter(p => visible.has(p.needsTool));
  const { upstream } = options;

  server.server.registerCapabilities({ prompts: {} });
  server.server.setRequestHandler(ListPromptsRequestSchema, async () => {
    const first = (await upstream?.list()) ?? [];
    const names = new Set(first.map(p => p.name));
    return { prompts: [...first, ...own.map(p => p.prompt).filter(p => !names.has(p.name))] };
  });
  server.server.setRequestHandler(GetPromptRequestSchema, async request => {
    const { name, arguments: args } = request.params;
    if (upstream && (await upstream.list()).some(p => p.name === name)) return upstream.get(name, args);
    const mine = own.find(p => p.prompt.name === name);
    if (!mine) throw new McpError(ErrorCode.InvalidParams, `Unknown prompt: ${name}`);
    return mine.get(args);
  });
}
