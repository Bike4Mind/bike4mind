import { describe, it, expect, vi } from 'vitest';
import { B4MLLMToolsList } from './llm';
import { getToolSideEffects, listDeclaredToolSideEffects } from './toolSideEffects';

describe('tool side-effect declarations', () => {
  it('declares a side-effect class for every tool in b4mLLMTools', () => {
    // The `Record<B4MLLMTools, ToolSideEffects>` annotation makes this a compile error too;
    // the runtime assertion is here so the failure names the tool rather than a type position.
    const undeclared = B4MLLMToolsList.filter(tool => getToolSideEffects(tool) === undefined);
    expect(undeclared).toEqual([]);
  });

  it('declares only valid classes', () => {
    const invalid = Object.entries(listDeclaredToolSideEffects()).filter(
      ([, effects]) => !['none', 'local', 'external'].includes(effects)
    );
    expect(invalid).toEqual([]);
  });

  it('classifies the read-only lookups that used to demand approval as `none`', () => {
    // The tools named in the agent-mode approval-fatigue report. Each is a pure lookup and
    // none has any business pausing a run.
    for (const tool of [
      'current_datetime',
      'sunrise_sunset',
      'planet_visibility',
      'wikipedia_on_this_day',
      'mission_status',
      'moon_phase',
      'iss_tracker',
    ]) {
      expect(getToolSideEffects(tool), tool).toBe('none');
    }
  });

  it('keeps the artifact-only visualization tools paired', () => {
    expect(getToolSideEffects('recharts')).toBe('local');
    expect(getToolSideEffects('mermaid_chart')).toBe('local');
  });

  it('classifies tools that mutate stored data or call out as `external`', () => {
    for (const tool of [
      'image_generation',
      'edit_image',
      'music_generation',
      'audio_generation',
      'excel_generation',
      'create_data_lake',
      'save_content_to_data_lake',
      'blog_publish',
      'delegate_to_agent',
      'bob_panel_read',
      'send_slack_message',
      'bash_execute',
      'delete_file',
    ]) {
      expect(getToolSideEffects(tool), tool).toBe('external');
    }
  });

  it('classifies the loop directive tools: status reads, issue and respond write', () => {
    expect(getToolSideEffects('loop_oversee_status')).toBe('none');
    expect(getToolSideEffects('loop_directive_issue')).toBe('external');
    expect(getToolSideEffects('loop_directive_respond')).toBe('external');
    expect(getToolSideEffects('loop_run_now')).toBe('external');
    expect(getToolSideEffects('loop_resume')).toBe('external');
  });

  it('declares nothing for names it has never heard of', () => {
    expect(getToolSideEffects('mcp__github__get_issue')).toBeUndefined();
    expect(getToolSideEffects('totally_unknown_tool')).toBeUndefined();
  });
});

describe('contributed tool side effects registry', () => {
  const load = async () => {
    vi.resetModules();
    return import('./toolSideEffects');
  };

  it('classifies a contributed tool and leaves unknown names undefined', async () => {
    const m = await load();
    expect(m.getToolSideEffects('fixture_tool')).toBeUndefined();
    m.registerContributedToolSideEffects({ fixture_tool: 'local', fixture_writer: 'external' });
    expect(m.getToolSideEffects('fixture_tool')).toBe('local');
    expect(m.getToolSideEffects('fixture_writer')).toBe('external');
    expect(m.getToolSideEffects('fixture_unlisted')).toBeUndefined();
    expect(m.getToolSideEffects('constructor')).toBeUndefined();
    expect(m.classifyToolPermission('fixture_tool', [], [])).toBe('allowed');
    expect(m.classifyToolPermission('fixture_writer', [], [])).toBe('needs_approval');
    expect(m.classifyToolPermission('fixture_unlisted', [], [])).toBe('needs_approval');
  });

  it('registers every member of a multi-tool contribution and allows each local one', async () => {
    const m = await load();
    const group = ['fixture_a', 'fixture_b', 'fixture_c', 'fixture_d', 'fixture_e'];
    for (const name of group) expect(m.classifyToolPermission(name, [], []), name).toBe('needs_approval');
    const result = m.registerContributedToolSideEffects(Object.fromEntries(group.map(name => [name, 'local'])));
    expect(result).toMatchObject({ registered: group, skippedDuplicates: [] });
    for (const name of group) expect(m.classifyToolPermission(name, [], []), name).toBe('allowed');
    expect(m.getToolSideEffects('fixture_f')).toBeUndefined();
  });

  it('keeps mcp tools gated even when a contribution names one', async () => {
    const m = await load();
    m.registerContributedToolSideEffects({ mcp__fixture__read: 'none' });
    expect(m.classifyToolPermission('mcp__fixture__read', [], [])).toBe('needs_approval');
  });

  it('rejects an invalid value or an empty name', async () => {
    const m = await load();
    expect(() => m.registerContributedToolSideEffects({ fixture_tool: 'safe' as never })).toThrow(/invalid value/);
    expect(() => m.registerContributedToolSideEffects({ '': 'none' })).toThrow(/empty tool name/);
  });

  it('rejects a conflicting override of a core entry and does not apply the map', async () => {
    const m = await load();
    expect(() => m.registerContributedToolSideEffects({ fixture_tool: 'none', web_search: 'external' })).toThrow(
      /conflicts/
    );
    expect(m.getToolSideEffects('web_search')).toBe('none');
    expect(m.getToolSideEffects('fixture_tool')).toBeUndefined();
  });

  it('skips an identical-value duplicate of a core entry', async () => {
    const m = await load();
    const result = m.registerContributedToolSideEffects({ web_search: 'none', fixture_tool: 'local' });
    expect(result).toMatchObject({ registered: ['fixture_tool'], skippedDuplicates: ['web_search'] });
    expect(m.getToolSideEffects('web_search')).toBe('none');
  });

  it('is one-shot', async () => {
    const m = await load();
    m.registerContributedToolSideEffects({});
    expect(() => m.registerContributedToolSideEffects({ fixture_tool: 'local' })).toThrow(/already registered/);
  });

  it('freezes the live contributed table', async () => {
    const m = await load();
    const { table } = m.registerContributedToolSideEffects({ fixture_tool: 'local' });
    expect(Object.isFrozen(table)).toBe(true);
    expect(() => {
      (table as Record<string, string>).fixture_tool = 'external';
    }).toThrow(TypeError);
    expect(() => {
      (table as Record<string, string>).added_tool = 'none';
    }).toThrow(TypeError);
    expect(m.getToolSideEffects('fixture_tool')).toBe('local');
    expect(m.getToolSideEffects('added_tool')).toBeUndefined();
  });

  it('rejects prototype-polluting keys instead of dropping them silently', async () => {
    const m = await load();
    for (const key of ['__proto__', 'constructor', 'prototype']) {
      const map = JSON.parse(`{"${key}": "none"}`) as Record<string, 'none'>;
      expect(() => m.registerContributedToolSideEffects(map)).toThrow(/unsafe tool name/);
    }
  });

  it('describes an invalid entry without throwing', async () => {
    const m = await load();
    expect(m.describeInvalidContributedToolSideEffect('fixture_tool', 'local')).toBeNull();
    expect(m.describeInvalidContributedToolSideEffect('fixture_tool', 'safe')).toMatch(/invalid value/);
    expect(m.describeInvalidContributedToolSideEffect('web_search', 'external')).toMatch(/conflicts/);
    expect(m.describeInvalidContributedToolSideEffect('__proto__', 'none')).toMatch(/unsafe/);
    expect(m.describeInvalidContributedToolSideEffect('web_search', 'none')).toBeNull();
  });
});
