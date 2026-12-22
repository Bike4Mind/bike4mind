import { describe, it, expect } from 'vitest';
import {
  canTrustTool,
  commandTextOf,
  isAutoAcceptable,
  isReadOnlyTool,
  sandboxedCommandArg,
  toolCategory,
  writePathOf,
} from './toolPolicy.js';
import type { ToolDescriptor, ToolEffect } from './toolDescriptor.js';

function descriptor(overrides: Partial<ToolDescriptor> = {}): ToolDescriptor {
  return { source: { kind: 'core' }, effect: 'read', approval: 'prompt_default', ...overrides };
}

describe('toolCategory', () => {
  it('returns the declared approval for a trusted source', () => {
    expect(toolCategory(descriptor({ approval: 'auto_approve' }))).toBe('auto_approve');
    expect(toolCategory(descriptor({ source: { kind: 'cli' }, approval: 'prompt_always' }))).toBe('prompt_always');
    expect(
      toolCategory(descriptor({ source: { kind: 'builtin-module', module: 'm' }, approval: 'auto_approve' }))
    ).toBe('auto_approve');
  });

  it('never lets a plugin skip the first prompt, but keeps a stricter declared tier', () => {
    const plugin = { kind: 'plugin', packageName: 'p' } as const;
    expect(toolCategory(descriptor({ source: plugin, approval: 'auto_approve' }))).toBe('prompt_default');
    expect(toolCategory(descriptor({ source: plugin, approval: 'prompt_default' }))).toBe('prompt_default');
    expect(toolCategory(descriptor({ source: plugin, approval: 'prompt_always' }))).toBe('prompt_always');
    expect(canTrustTool(descriptor({ source: plugin, approval: 'auto_approve' }))).toBe(true);
  });

  it('forces prompt_always for MCP and hook sources whatever they declare', () => {
    expect(toolCategory(descriptor({ source: { kind: 'mcp', server: 's' }, approval: 'auto_approve' }))).toBe(
      'prompt_always'
    );
    expect(toolCategory(descriptor({ source: { kind: 'hook' }, approval: 'auto_approve' }))).toBe('prompt_always');
  });

  it('falls back to prompt_default for an unresolved tool', () => {
    expect(toolCategory(undefined)).toBe('prompt_default');
  });
});

describe('canTrustTool', () => {
  it('is false only for prompt_always', () => {
    expect(canTrustTool(descriptor({ approval: 'prompt_always' }))).toBe(false);
    expect(canTrustTool(descriptor({ approval: 'prompt_default' }))).toBe(true);
    expect(canTrustTool(descriptor({ approval: 'auto_approve' }))).toBe(true);
    expect(canTrustTool(undefined)).toBe(true);
    expect(canTrustTool(descriptor({ source: { kind: 'mcp', server: 's' }, approval: 'auto_approve' }))).toBe(false);
  });
});

describe('isReadOnlyTool', () => {
  it('believes the declared effect of a builtin module', () => {
    expect(isReadOnlyTool(descriptor({ source: { kind: 'builtin-module', module: 'm' }, effect: 'read' }))).toBe(true);
  });

  it.each<[ToolEffect, boolean]>([
    ['none', true],
    ['session', true],
    ['read', true],
    ['write', false],
    ['execute', false],
  ])('derives read-only from effect %s', (effect, expected) => {
    expect(isReadOnlyTool(descriptor({ effect }))).toBe(expected);
  });

  it('never treats an MCP, hook or plugin tool as read-only', () => {
    expect(isReadOnlyTool(descriptor({ source: { kind: 'mcp', server: 's' }, effect: 'read' }))).toBe(false);
    expect(isReadOnlyTool(descriptor({ source: { kind: 'plugin', packageName: 'p' }, effect: 'none' }))).toBe(false);
    expect(isReadOnlyTool(descriptor({ source: { kind: 'hook' }, effect: 'none' }))).toBe(false);
  });

  it('never treats an unresolved tool as read-only', () => {
    expect(isReadOnlyTool(undefined)).toBe(false);
  });
});

describe('commandTextOf / writePathOf', () => {
  it('reads the declared argument', () => {
    expect(commandTextOf(descriptor({ commandArg: 'command' }), { command: 'ls' })).toBe('ls');
    expect(writePathOf(descriptor({ writePathArg: 'path' }), { path: 'a.txt' })).toBe('a.txt');
  });

  it('returns undefined without a declared argument, a string value or an args object', () => {
    expect(commandTextOf(descriptor(), { command: 'ls' })).toBeUndefined();
    expect(commandTextOf(descriptor({ commandArg: 'command' }), { command: 42 })).toBeUndefined();
    expect(commandTextOf(descriptor({ commandArg: 'command' }), null)).toBeUndefined();
    expect(commandTextOf(undefined, { command: 'ls' })).toBeUndefined();
    expect(writePathOf(descriptor(), { path: 'a.txt' })).toBeUndefined();
    expect(writePathOf(descriptor({ writePathArg: 'path' }), { path: '' })).toBeUndefined();
    expect(writePathOf(descriptor({ writePathArg: 'path' }), 'a.txt')).toBeUndefined();
  });
});

describe('sandboxedCommandArg', () => {
  const sandboxed = { commandArg: 'command', sandbox: 'command' } as const;

  it('returns the command argument for a core tool that declares the sandbox', () => {
    expect(sandboxedCommandArg(descriptor(sandboxed))).toBe('command');
  });

  it('is undefined without a declaration or a command argument', () => {
    expect(sandboxedCommandArg(descriptor({ commandArg: 'command' }))).toBeUndefined();
    expect(sandboxedCommandArg(descriptor({ sandbox: 'command' }))).toBeUndefined();
    expect(sandboxedCommandArg(undefined)).toBeUndefined();
  });

  it.each([
    ['plugin', { kind: 'plugin', packageName: 'p' }],
    ['mcp', { kind: 'mcp', server: 's' }],
    ['hook', { kind: 'hook' }],
    ['cli', { kind: 'cli' }],
    ['builtin-module', { kind: 'builtin-module', module: 'm' }],
  ] as const)('strips the declaration from a %s source', (_label, source) => {
    expect(sandboxedCommandArg(descriptor({ ...sandboxed, source }))).toBeUndefined();
  });
});

describe('isAutoAcceptable', () => {
  const fileEdit = { effect: 'write' as const, approval: 'prompt_always' as const, writePathArg: 'path' };

  it('covers prompt_default tools', () => {
    expect(isAutoAcceptable(descriptor())).toBe(true);
  });

  it('excludes a tool the catalog cannot resolve', () => {
    expect(isAutoAcceptable(undefined)).toBe(false);
  });

  it('excludes plugin tools, which cannot skip their first prompt', () => {
    expect(isAutoAcceptable(descriptor({ source: { kind: 'plugin', packageName: 'p' }, effect: 'none' }))).toBe(false);
    expect(isAutoAcceptable(descriptor({ source: { kind: 'plugin', packageName: 'p' }, ...fileEdit }))).toBe(false);
  });

  it('covers a core file edit that declares writePathArg', () => {
    expect(isAutoAcceptable(descriptor(fileEdit))).toBe(true);
  });

  it('excludes prompt_always tools that are not checkpointed file edits', () => {
    expect(isAutoAcceptable(descriptor({ effect: 'execute', approval: 'prompt_always' }))).toBe(false);
    expect(isAutoAcceptable(descriptor({ effect: 'write', approval: 'prompt_always' }))).toBe(false);
    expect(isAutoAcceptable(descriptor({ effect: 'execute', approval: 'prompt_always', writePathArg: 'p' }))).toBe(
      false
    );
  });

  it('never believes a writePathArg claimed by a builtin-module, MCP, hook or plugin tool', () => {
    expect(isAutoAcceptable(descriptor({ ...fileEdit, source: { kind: 'builtin-module', module: 'm' } }))).toBe(false);
    expect(isAutoAcceptable(descriptor({ ...fileEdit, source: { kind: 'mcp', server: 's' } }))).toBe(false);
    expect(isAutoAcceptable(descriptor({ ...fileEdit, source: { kind: 'hook' } }))).toBe(false);
    expect(isAutoAcceptable(descriptor({ ...fileEdit, source: { kind: 'plugin', packageName: 'p' } }))).toBe(false);
  });
});
