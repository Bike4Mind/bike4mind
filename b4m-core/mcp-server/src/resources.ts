import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { ToolContext } from './context';
import { PUBLISH_RULES } from './docs/publishRules';
import { registerDeclaredResources, selectTools } from './register';

export const PUBLISH_RULES_URI = 'b4m://docs/publish-rules';

/** Registers the package's resources `ctx` may see: the notebook templates, and the publish rules when it can publish. */
export function registerBike4MindResources(server: McpServer, ctx: ToolContext): void {
  registerDeclaredResources(server, ctx);
  if (!selectTools(ctx).some(t => t.name === 'publish_live_artifact')) return;
  server.registerResource(
    'publish-rules',
    PUBLISH_RULES_URI,
    {
      title: 'Live Artifact publish rules',
      description: 'Slugs, file limits, republish, visibility, gates, confirmation and share links.',
      mimeType: 'text/markdown',
    },
    async uri => ({ contents: [{ uri: uri.href, mimeType: 'text/markdown', text: PUBLISH_RULES }] })
  );
}
