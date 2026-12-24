import { ResourceTemplate, type McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import type { ToolContext } from './context';
import { jobTools } from './jobs/tools';
import type { Prompt } from './prompt';
import type { Resource } from './resource';
import { fail } from './results';
import type { Tool } from './tool';
import type { ToolsetId } from './toolsets';
import { aboutTools } from './toolsets/about';
import { agentTools } from './toolsets/agents';
import { bobTools } from './toolsets/bob';
import { accountTools } from './toolsets/account';
import { lakeTools } from './toolsets/lakes';
import { chatTools } from './toolsets/chat';
import { generateTools } from './toolsets/generate';
import { liveArtifactPrompts, liveArtifactResources, liveArtifactTools } from './toolsets/liveArtifacts';
import { notebookPrompts, notebookResources, notebookTools } from './toolsets/notebooks';
import { searchFetchTools } from './toolsets/searchFetch';
import { skillTools } from './toolsets/skills';
import { artifactWriteTools } from './toolsets/artifactsWrite';
import { createTools } from './toolsets/create';
import { fileTools } from './toolsets/files';
import { functionTools } from './toolsets/functions';
import { functionAuthorTools } from './toolsets/functionsAuthor';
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
  ...searchFetchTools,
  ...skillTools,
  ...artifactWriteTools,
  ...createTools,
  ...fileTools,
  ...functionTools,
  ...functionAuthorTools,
  ...notebookAdminTools,
  ...projectTools,
  ...researchTools,
  ...agentTools,
  ...bobTools,
];
export const ALL_RESOURCES: readonly Resource[] = [...liveArtifactResources, ...notebookResources];
export const ALL_PROMPTS: readonly Prompt[] = [...liveArtifactPrompts, ...notebookPrompts];

interface Gated {
  name: string;
  toolset: ToolsetId;
  scope: string | null;
  alsoScopes?: readonly string[];
  stdioAlternateScopes?: readonly string[];
  hosted?: false;
}

/** The parts of a ToolContext gating reads. `kind` absent counts as hosted, so a stdio-only item never leaks. */
export type GateContext = Pick<ToolContext, 'toolsets' | 'scopes'> & { kind?: ToolContext['kind'] };

/** What `ctx` may see: transport, toolset, then scope, sorted by name. Pure, so listing is deterministic. */
export function selectGated<T extends Gated>(ctx: GateContext, items: readonly T[]): T[] {
  const scopes = ctx.scopes;
  const accepted = (tool: T) => [
    tool.scope,
    ...(tool.alsoScopes ?? []),
    ...(ctx.kind === 'stdio' ? (tool.stdioAlternateScopes ?? []) : []),
  ];
  return items
    .filter(t => t.hosted !== false || ctx.kind === 'stdio')
    .filter(t => ctx.toolsets.has(t.toolset))
    .filter(t => t.scope === null || scopes === 'all' || accepted(t).some(s => s !== null && scopes.includes(s)))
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
  const register = (
    name: string,
    tool: Tool,
    inputSchema: z.ZodRawShape,
    toArgs: (args: unknown) => unknown,
    handler: Tool['handler'] = tool.handler
  ) => {
    server.registerTool(
      name,
      {
        title: tool.title,
        description: name === tool.name ? tool.description : `Deprecated: use ${tool.name}. ${tool.description}`,
        inputSchema: z.object(inputSchema),
        outputSchema: z.object(tool.outputSchema),
        annotations: tool.annotations,
      },
      async (args: Record<string, unknown>) => {
        try {
          return await handler(toArgs(args) as Record<string, unknown>, ctx);
        } catch (error) {
          return fail(`${name} failed: ${errorText(error)}`);
        }
      }
    );
    names.push(name);
  };

  for (const tool of selectTools(ctx, tools)) {
    const canonical = z.object(tool.inputSchema);
    /** Maps old arguments, then parses them as the tool's own, so the handler only ever sees its own shape. */
    const mapped = (mapArgs: (args: Record<string, unknown>) => Record<string, unknown>) => (args: unknown) => {
      const parsed = canonical.safeParse(mapArgs(args as Record<string, unknown>));
      if (!parsed.success) throw new Error(`use ${tool.name}: ${z.prettifyError(parsed.error)}`);
      return parsed.data;
    };
    const legacy = ctx.kind === 'stdio' ? tool.stdioLegacyArgs : undefined;
    if (legacy) {
      register(tool.name, tool, { ...tool.inputSchema, ...legacy.inputSchema }, mapped(legacy.mapArgs));
    } else {
      register(tool.name, tool, tool.inputSchema, args => args);
    }
    for (const alias of ctx.kind === 'stdio' ? (tool.stdioAliases ?? []) : []) {
      if (typeof alias === 'string') {
        register(alias, tool, tool.inputSchema, args => args);
        continue;
      }
      register(alias.name, tool, alias.inputSchema, mapped(alias.mapArgs), alias.handler);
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
