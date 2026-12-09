import type { GetPromptResult } from '@modelcontextprotocol/sdk/types.js';
import type { z } from 'zod';
import type { ToolContext } from './context';
import type { ToolsetId } from './toolsets';

/** MCP prompt arguments are strings on the wire, so each argument schema is a string schema. */
type PromptArgs = Record<string, z.ZodString | z.ZodOptional<z.ZodString>>;

export interface PromptDefinition<A extends PromptArgs> {
  /** kebab-case, as clients show it in a slash menu. */
  name: string;
  title: string;
  description: string;
  toolset: ToolsetId;
  scope: string | null;
  argsSchema: A;
  build: (args: z.infer<z.ZodObject<A>>, ctx: ToolContext) => GetPromptResult | Promise<GetPromptResult>;
}

/** A registered prompt with its argument types erased. */
export interface Prompt {
  name: string;
  title: string;
  description: string;
  toolset: ToolsetId;
  scope: string | null;
  argsSchema: PromptArgs;
  build: (args: Record<string, string | undefined>, ctx: ToolContext) => GetPromptResult | Promise<GetPromptResult>;
}

export function definePrompt<A extends PromptArgs>(def: PromptDefinition<A>): Prompt {
  // The MCP server validates args against argsSchema before build runs, so the cast only restores the type.
  return def as unknown as Prompt;
}
