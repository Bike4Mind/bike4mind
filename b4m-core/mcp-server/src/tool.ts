import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type { z } from 'zod';
import type { ToolContext } from './context';
import type { ToolsetId } from './toolsets';

/** All four hints are required, with no defaults, so each tool states its blast radius on purpose. */
export interface ToolHints {
  readOnlyHint: boolean;
  destructiveHint: boolean;
  idempotentHint: boolean;
  openWorldHint: boolean;
}

export interface ToolDefinition<I extends z.ZodRawShape, O extends z.ZodRawShape> {
  /** `verb_noun` in snake_case, e.g. `list_public_models`. */
  name: string;
  title: string;
  description: string;
  toolset: ToolsetId;
  /** API-key scope needed to list the tool; `null` for a tool that works (or fails gracefully) without one. */
  scope: string | null;
  /** Other scopes every route the tool calls accepts on either transport. `scope` is the one whoami names. */
  alsoScopes?: readonly string[];
  /** Other accepted scopes surfaced only to stdio clients. Must match the route contracts. */
  stdioAlternateScopes?: readonly string[];
  annotations: ToolHints;
  inputSchema: I;
  outputSchema: O;
  /** Former names still registered on stdio only, with a deprecation note, so existing stdio configs keep working. */
  stdioAliases?: readonly StdioAlias[];
  /** `false` keeps the tool off the hosted server (stdio only) until its hosted exposure is reviewed. */
  hosted?: false;
  /**
   * Argument names the old CLI tool of the same name took. On stdio they are listed beside the tool's own and
   * `mapArgs` maps (or, by throwing, refuses) them, so an old caller is never silently dropped.
   */
  stdioLegacyArgs?: LegacyArgs;
  handler: (args: z.infer<z.ZodObject<I>>, ctx: ToolContext) => Promise<CallToolResult>;
}

/**
 * A former tool name. The object form keeps a former argument shape working: the alias is listed with
 * `inputSchema`, and `mapArgs` turns its parsed arguments into the tool's own, which are then parsed against the
 * tool's schema. `mapArgs` may throw to refuse an argument it cannot carry over; the message is the tool error.
 */
export type StdioAlias =
  | string
  | {
      name: string;
      inputSchema: z.ZodRawShape;
      mapArgs: (args: Record<string, unknown>) => Record<string, unknown>;
      /** Runs in place of the tool's handler, on the mapped arguments, where the old tool behaved differently. */
      handler?: (args: Record<string, unknown>, ctx: ToolContext) => Promise<CallToolResult>;
    };

export interface LegacyArgs {
  inputSchema: z.ZodRawShape;
  mapArgs: (args: Record<string, unknown>) => Record<string, unknown>;
}

export const aliasName = (alias: StdioAlias): string => (typeof alias === 'string' ? alias : alias.name);

/** A registered tool with its schemas erased, so differently-typed tools fit in one list. */
export interface Tool {
  name: string;
  title: string;
  description: string;
  toolset: ToolsetId;
  scope: string | null;
  alsoScopes?: readonly string[];
  stdioAlternateScopes?: readonly string[];
  annotations: ToolHints;
  inputSchema: z.ZodRawShape;
  outputSchema: z.ZodRawShape;
  stdioAliases?: readonly StdioAlias[];
  hosted?: false;
  stdioLegacyArgs?: LegacyArgs;
  handler: (args: Record<string, unknown>, ctx: ToolContext) => Promise<CallToolResult>;
}

export function defineTool<I extends z.ZodRawShape, O extends z.ZodRawShape>(def: ToolDefinition<I, O>): Tool {
  // The MCP server validates `args` against `inputSchema` before the handler runs, so the cast only restores the type.
  return def as unknown as Tool;
}
