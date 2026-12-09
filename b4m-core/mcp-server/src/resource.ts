import type { ReadResourceResult } from '@modelcontextprotocol/sdk/types.js';
import type { ToolContext } from './context';
import type { ToolsetId } from './toolsets';

/** One listed instance of a resource template. */
export interface ResourceEntry {
  uri: string;
  name: string;
}

/** A resource template, listed and filtered by toolset and scope exactly like a tool (see selectTools). */
export interface Resource {
  /** Registration name, snake_case. */
  name: string;
  title: string;
  description: string;
  /** RFC 6570 template, e.g. `b4m://notebook/{id}`. */
  uriTemplate: string;
  mimeType: string;
  toolset: ToolsetId;
  scope: string | null;
  list?: (ctx: ToolContext) => Promise<ResourceEntry[]>;
  /** Throws an Error with an actionable message on failure; the server sends it as the JSON-RPC error. */
  read: (uri: URL, variables: Record<string, string>, ctx: ToolContext) => Promise<ReadResourceResult>;
}

export const defineResource = (def: Resource): Resource => def;
