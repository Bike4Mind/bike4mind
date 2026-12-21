import type { ToolCategory, ToolDescriptor, ToolEffect, ToolSource } from './toolDescriptor.js';

/**
 * Every policy decision about a tool, derived from its descriptor. `undefined` is a tool the
 * catalog could not resolve: it prompts by default and is never treated as read-only, so an
 * unregistered tool is blocked in plan mode and runs outside parallel read batches.
 */

const UNKNOWN_TOOL_CATEGORY: ToolCategory = 'prompt_default';

const READ_ONLY_EFFECTS: ReadonlySet<ToolEffect> = new Set<ToolEffect>(['none', 'session', 'read']);

/**
 * How far a source's own declarations are believed. Core, cli and builtin-module tools ship in
 * this repo and are reviewed, so their descriptor is taken as written. A plugin is third-party
 * code the user installed and enabled: it can be trusted per tool after a prompt, but cannot
 * skip the first prompt or claim to be read-only. MCP tools and lifecycle hooks always prompt.
 */
function categoryCeiling(source: ToolSource): ToolCategory | undefined {
  switch (source.kind) {
    case 'mcp':
    case 'hook':
      return 'prompt_always';
    case 'plugin':
      return 'prompt_default';
    default:
      return undefined;
  }
}

function believesDeclaredEffect(source: ToolSource): boolean {
  return categoryCeiling(source) === undefined;
}

export function toolCategory(descriptor: ToolDescriptor | undefined): ToolCategory {
  if (!descriptor) return UNKNOWN_TOOL_CATEGORY;
  const ceiling = categoryCeiling(descriptor.source);
  if (ceiling === 'prompt_always') return ceiling;
  if (ceiling === 'prompt_default' && descriptor.approval === 'auto_approve') return ceiling;
  return descriptor.approval;
}

/** Whether a prompt_default trust decision can be persisted for the tool. */
export function canTrustTool(descriptor: ToolDescriptor | undefined): boolean {
  return toolCategory(descriptor) !== 'prompt_always';
}

const AUTO_ACCEPT_EDIT_SOURCES: ReadonlySet<ToolSource['kind']> = new Set(['core', 'cli']);

/**
 * Whether auto-accept mode (Shift+Tab) may skip this tool's prompt: every resolved
 * prompt_default tool except a plugin's (a plugin cannot skip its first prompt, see
 * categoryCeiling; an unresolved tool may be one a hot-reload just removed), plus a core
 * file edit that declares `writePathArg`, which the gateway checkpoints before the write so
 * /undo can restore it (stages/checkpoint.ts). Every other prompt_always tool (shell, git,
 * skill, MCP, hook) keeps prompting. Must stay in sync with the StatusBar auto-accept label.
 */
export function isAutoAcceptable(descriptor: ToolDescriptor | undefined): boolean {
  if (!descriptor || descriptor.source.kind === 'plugin') return false;
  if (toolCategory(descriptor) !== 'prompt_always') return true;
  if (!descriptor || !AUTO_ACCEPT_EDIT_SOURCES.has(descriptor.source.kind)) return false;
  return descriptor.effect === 'write' && descriptor.writePathArg !== undefined;
}

/** Read-only tools run in plan mode and in parallel batches; the rest are blocked / sequential. */
export function isReadOnlyTool(descriptor: ToolDescriptor | undefined): boolean {
  if (!descriptor) return false;
  if (!believesDeclaredEffect(descriptor.source)) return false;
  return READ_ONLY_EFFECTS.has(descriptor.effect);
}

/** The shell command text the risk gate classifies, when the tool has one in `args`. */
export function commandTextOf(descriptor: ToolDescriptor | undefined, args: unknown): string | undefined {
  return stringArg(args, descriptor?.commandArg);
}

/**
 * The argument holding the command the OS sandbox wraps, or undefined when the tool is not
 * sandboxed. Only core tools may declare it: a sandboxed call can skip the prompt in
 * auto-allow mode, so a plugin or MCP descriptor must not be able to claim it.
 */
export function sandboxedCommandArg(descriptor: ToolDescriptor | undefined): string | undefined {
  if (descriptor?.sandbox !== 'command' || descriptor.source.kind !== 'core') return undefined;
  return descriptor.commandArg;
}

/** The path a file-writing tool will write, when the tool declares one and `args` carries it. */
export function writePathOf(descriptor: ToolDescriptor | undefined, args: unknown): string | undefined {
  const writePath = stringArg(args, descriptor?.writePathArg);
  return writePath ? writePath : undefined;
}

function stringArg(args: unknown, field: string | undefined): string | undefined {
  if (!field || args === null || typeof args !== 'object') return undefined;
  const value = (args as Record<string, unknown>)[field];
  return typeof value === 'string' ? value : undefined;
}
