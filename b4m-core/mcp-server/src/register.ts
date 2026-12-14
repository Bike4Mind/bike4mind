import { ResourceTemplate, type McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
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
];
export const ALL_RESOURCES: readonly Resource[] = [...liveArtifactResources, ...notebookResources];
export const ALL_PROMPTS: readonly Prompt[] = [...liveArtifactPrompts, ...notebookPrompts];

interface Gated {
  name: string;
  toolset: ToolsetId;
  scope: string | null;
  hosted?: false;
}

/** The parts of a ToolContext gating reads. `kind` absent counts as hosted, so a stdio-only item never leaks. */
export type GateContext = Pick<ToolContext, 'toolsets' | 'scopes'> & { kind?: ToolContext['kind'] };

/** What `ctx` may see: transport, toolset, then scope, sorted by name. Pure, so listing is deterministic. */
export function selectGated<T extends Gated>(ctx: GateContext, items: readonly T[]): T[] {
  const scopes = ctx.scopes;
  return items
    .filter(t => t.hosted !== false || ctx.kind === 'stdio')
    .filter(t => ctx.toolsets.has(t.toolset))
    .filter(t => t.scope === null || scopes === 'all' || scopes.includes(t.scope))
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

export function selectTools(ctx: GateContext, tools: readonly Tool[] = ALL_TOOLS): Tool[] {
  return selectGated(ctx, tools);
}

/** Tools in enabled toolsets that the credential's scopes keep it from seeing. */
export function hiddenTools(ctx: GateContext, tools: readonly Tool[] = ALL_TOOLS): Tool[] {
  const visible = new Set(selectTools(ctx, tools));
  return selectTools({ ...ctx, scopes: 'all' }, tools).filter(tool => !visible.has(tool));
}

/** Toolsets whose every tool is read-only, derived from the annotations so a new write tool cannot slip in. */
export function readOnlyToolsets(tools: readonly Tool[] = ALL_TOOLS): ToolsetId[] {
  const writes = new Set(tools.filter(t => !t.annotations.readOnlyHint).map(t => t.toolset));
  return [...new Set(tools.map(t => t.toolset))].filter(id => !writes.has(id)).sort();
}

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

/**
 * Registers the tools `ctx` allows on `server` and returns their names. On stdio a tool's `stdioAliases` are
 * registered too, under the same handler, so configs written for the old CLI server keep working.
 */
export function registerBike4MindTools(
  server: McpServer,
  ctx: ToolContext,
  tools: readonly Tool[] = ALL_TOOLS
): string[] {
  const names: string[] = [];
  const register = (name: string, tool: Tool, inputSchema: z.ZodRawShape, toArgs: (args: unknown) => unknown) => {
    server.registerTool(
      name,
      {
        title: tool.title,
        description: name === tool.name ? tool.description : `Deprecated: use ${tool.name}. ${tool.description}`,
        inputSchema,
        outputSchema: tool.outputSchema,
        annotations: tool.annotations,
      },
      async args => {
        try {
          return await tool.handler(toArgs(args) as Record<string, unknown>, ctx);
        } catch (error) {
          return fail(`${name} failed: ${errorText(error)}`);
        }
      }
    );
    names.push(name);
  };

  for (const tool of selectTools(ctx, tools)) {
    register(tool.name, tool, tool.inputSchema, args => args);
    for (const alias of ctx.kind === 'stdio' ? (tool.stdioAliases ?? []) : []) {
      if (typeof alias === 'string') {
        register(alias, tool, tool.inputSchema, args => args);
        continue;
      }
      const canonical = z.object(tool.inputSchema);
      register(alias.name, tool, alias.inputSchema, args => {
        const parsed = canonical.safeParse(alias.mapArgs(args as Record<string, unknown>));
        if (!parsed.success) throw new Error(`use ${tool.name}: ${z.prettifyError(parsed.error)}`);
        return parsed.data;
      });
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
