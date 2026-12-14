import { ResourceTemplate, type McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { ToolContext } from './context';
import { jobTools } from './jobs/tools';
import type { Prompt } from './prompt';
import type { Resource } from './resource';
import { fail } from './results';
import type { Tool } from './tool';
import type { ToolsetId } from './toolsets';
import { aboutTools } from './toolsets/about';
import { accountTools } from './toolsets/account';
import { lakeTools } from './toolsets/lakes';
import { chatTools } from './toolsets/chat';
import { generateTools } from './toolsets/generate';
import { liveArtifactPrompts, liveArtifactResources, liveArtifactTools } from './toolsets/liveArtifacts';
import { notebookPrompts, notebookResources, notebookTools } from './toolsets/notebooks';
import { skillTools } from './toolsets/skills';
import { artifactWriteTools } from './toolsets/artifactsWrite';
import { createTools } from './toolsets/create';
import { fileTools } from './toolsets/files';
import { functionTools } from './toolsets/functions';
import { notebookAdminTools } from './toolsets/notebookAdmin';
import { projectTools } from './toolsets/projects';
import { researchTools } from './toolsets/research';

/** Every tool the package ships. Add a toolset's tools here. */
export const ALL_TOOLS: readonly Tool[] = [
  ...aboutTools,
  ...accountTools,
  ...chatTools,
  ...generateTools,
  ...jobTools,
  ...lakeTools,
  ...liveArtifactTools,
  ...notebookTools,
  ...skillTools,
  ...artifactWriteTools,
  ...createTools,
  ...fileTools,
  ...functionTools,
  ...notebookAdminTools,
  ...projectTools,
  ...researchTools,
];
export const ALL_RESOURCES: readonly Resource[] = [...liveArtifactResources, ...notebookResources];
export const ALL_PROMPTS: readonly Prompt[] = [...liveArtifactPrompts, ...notebookPrompts];

interface Gated {
  name: string;
  toolset: ToolsetId;
  scope: string | null;
  alsoScopes?: readonly string[];
}

/** What `ctx` may see: toolset first, then scope, sorted by name. Pure, so listing is deterministic. */
export function selectGated<T extends Gated>(ctx: Pick<ToolContext, 'toolsets' | 'scopes'>, items: readonly T[]): T[] {
  const scopes = ctx.scopes;
  return items
    .filter(t => ctx.toolsets.has(t.toolset))
    .filter(
      t =>
        t.scope === null ||
        scopes === 'all' ||
        scopes.includes(t.scope) ||
        (t.alsoScopes ?? []).some(s => scopes.includes(s))
    )
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

export function selectTools(ctx: Pick<ToolContext, 'toolsets' | 'scopes'>, tools: readonly Tool[] = ALL_TOOLS): Tool[] {
  return selectGated(ctx, tools);
}

/** Tools in enabled toolsets that the credential's scopes keep it from seeing. */
export function hiddenTools(ctx: Pick<ToolContext, 'toolsets' | 'scopes'>, tools: readonly Tool[] = ALL_TOOLS): Tool[] {
  const visible = new Set(selectTools(ctx, tools));
  return selectTools({ toolsets: ctx.toolsets, scopes: 'all' }, tools).filter(tool => !visible.has(tool));
}

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

/**
 * Registers the tools `ctx` allows on `server` and returns their names. On stdio a tool's `stdioAliases` are
 * registered too, under the same handler, so configs written for the old CLI server keep working.
 */
export function registerBike4MindTools(server: McpServer, ctx: ToolContext): string[] {
  const names: string[] = [];
  for (const tool of selectTools(ctx)) {
    const aliases = ctx.kind === 'stdio' ? (tool.stdioAliases ?? []) : [];
    for (const name of [tool.name, ...aliases]) {
      server.registerTool(
        name,
        {
          title: tool.title,
          description: name === tool.name ? tool.description : `Deprecated: use ${tool.name}. ${tool.description}`,
          inputSchema: tool.inputSchema,
          outputSchema: tool.outputSchema,
          annotations: tool.annotations,
        },
        async args => {
          try {
            return await tool.handler(args as Record<string, unknown>, ctx);
          } catch (error) {
            return fail(`${name} failed: ${errorText(error)}`);
          }
        }
      );
      names.push(name);
    }
  }
  return names;
}

/** Registers the resource templates `ctx` allows and returns their names. */
export function registerDeclaredResources(
  server: McpServer,
  ctx: ToolContext,
  resources: readonly Resource[] = ALL_RESOURCES
): string[] {
  const selected = selectGated(ctx, resources);
  for (const r of selected) {
    const list = r.list;
    const template = new ResourceTemplate(r.uriTemplate, {
      list: list
        ? async () => ({
            resources: (await list(ctx)).map(e => ({ ...e, mimeType: r.mimeType })),
          })
        : undefined,
    });
    server.registerResource(
      r.name,
      template,
      { title: r.title, description: r.description, mimeType: r.mimeType },
      (uri, vars) =>
        r.read(uri, Object.fromEntries(Object.entries(vars).map(([k, v]) => [k, Array.isArray(v) ? v[0] : v])), ctx)
    );
  }
  return selected.map(r => r.name);
}
