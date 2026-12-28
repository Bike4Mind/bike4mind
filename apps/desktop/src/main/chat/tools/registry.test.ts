import { describe, expect, it } from 'vitest';
import { publicVideoModel } from '../media/__fixtures__/videoModels';
import { findTool, isOfferedEditTool, offeredMediaToolNames, toolsForRequest } from './registry';
import type { ToolSchema } from './types';

const names = (options: Parameters<typeof toolsForRequest>[0]) =>
  toolsForRequest(options).map(entry => entry.toolSchema.name);

const mcpSchema: ToolSchema = {
  name: 'mcp__notion_search',
  description: 'from a server',
  parameters: { type: 'object', properties: {} },
};

/**
 * The seam where the four tool families meet. Each becomes available for its own unrelated
 * reason, so the combinations are what is worth pinning: a Code session with a project, a
 * signed-in session and a connected MCP server gets all four at once, and each family being
 * off must subtract only itself.
 */
describe('toolsForRequest', () => {
  it('declares only the plan tool and the orchestrator label when nothing else is available', () => {
    expect(names({ roots: [], media: false, host: false })).toEqual(['todo_write', 'orchestrator_label']);
  });

  // It labels the caller's own sidebar row, so it needs no folder, project or user present.
  it('offers orchestrator_label in every non-Studio conversation, once', () => {
    for (const options of [
      { roots: [], media: false, host: false },
      { roots: ['/tmp'], media: true, host: true, ask: true, delegates: true },
    ]) {
      expect(names(options).filter(name => name === 'orchestrator_label')).toEqual(['orchestrator_label']);
    }
    expect(names({ studio: true, roots: [], media: true, host: false })).not.toContain('orchestrator_label');
  });

  // A projectless Chat session has no roots; the plan lives in the transcript and needs none.
  it('offers todo_write without a granted folder, and once alongside the local tools', () => {
    for (const options of [
      { roots: [], media: false, host: false },
      { roots: [], media: true, host: true, ask: true, browser: true, web: true, skills: true },
      { roots: [], media: false, host: false, modelId: 'gpt-5' },
      { roots: ['/tmp'], media: false, host: false },
    ]) {
      expect(names(options).filter(name => name === 'todo_write')).toEqual(['todo_write']);
    }
    expect(names({ roots: [], media: false, host: false })).not.toContain('file_read');
  });

  // It reads from the server session's media and writes into the project, so it needs both.
  it('offers save_generated_image only with a signed-in session AND a granted folder', () => {
    expect(names({ roots: ['/tmp'], media: true, host: false })).toContain('save_generated_image');
    expect(names({ roots: [], media: true, host: false })).not.toContain('save_generated_image');
    expect(names({ roots: ['/tmp'], media: false, host: false })).not.toContain('save_generated_image');
  });

  it('declares all four families together', () => {
    const declared = names({ roots: ['/tmp'], media: true, host: true, mcp: [mcpSchema] });
    expect(declared).toContain('bash_execute');
    expect(declared).toContain('generate_image');
    expect(declared).toContain('session_spawn');
    expect(declared).toContain('mcp__notion_search');
  });

  it('declares the ten simulator tools only when the simulator is available', () => {
    const declared = names({ roots: [], media: false, host: false, simulator: true });
    expect(declared.filter(name => name.startsWith('simulator_')).sort()).toEqual(
      [
        'simulator_appearance',
        'simulator_boot',
        'simulator_build',
        'simulator_devices',
        'simulator_input',
        'simulator_launch',
        'simulator_open_url',
        'simulator_rotate',
        'simulator_screenshot',
        'simulator_view',
      ].sort()
    );
    for (const options of [{ simulator: false }, {}]) {
      const none = names({ roots: [], media: false, host: false, ...options });
      expect(none.filter(name => name.startsWith('simulator_'))).toEqual([]);
    }
  });

  it('declares the seven Bob tools only when Bob is available', () => {
    const bobNames = [
      'bob_read_site',
      'bob_compare_sites',
      'bob_recheck',
      'get_bob_report',
      'get_bob_comparison',
      'list_bob_reports',
      'bob_runs_left',
    ];
    const declared = names({ roots: [], media: false, host: false, bob: true });
    expect(declared).toEqual(expect.arrayContaining(bobNames));
    for (const options of [{ bob: false }, {}]) {
      const none = names({ roots: [], media: false, host: false, ...options });
      for (const name of bobNames) expect(none).not.toContain(name);
    }
    for (const name of bobNames) expect(findTool(name)).toBeDefined();
  });

  it('declares the Slack tools only when Slack is connected, and never in a Studio session', () => {
    const slackNames = ['search_messages', 'read_message', 'read_thread', 'find_user'];
    expect(names({ roots: [], media: false, host: false, slack: true })).toEqual(expect.arrayContaining(slackNames));
    for (const options of [{ slack: false }, {}, { slack: true, studio: true }]) {
      const none = names({ roots: [], media: false, host: false, ...options });
      for (const name of slackNames) expect(none).not.toContain(name);
    }
  });

  it('declares generate_video only when the server offers a video model', () => {
    const gemini = publicVideoModel('gemini-omni-1.1-flash');
    expect(names({ roots: [], media: true, host: false })).not.toContain('generate_video');
    expect(names({ roots: [], media: true, host: false, video: [] })).not.toContain('generate_video');
    expect(names({ roots: [], media: false, host: false, video: [gemini] })).not.toContain('generate_video');

    const [video] = toolsForRequest({ roots: [], media: true, host: false, video: [gemini] }).filter(
      entry => entry.toolSchema.name === 'generate_video'
    );
    // The schema names only what this server offers, so the model cannot ask for anything else.
    expect(video.toolSchema.parameters.properties.model).toMatchObject({ enum: ['gemini-omni-1.1-flash'] });
    expect(video.toolSchema.parameters.properties.aspectRatio).toMatchObject({ enum: ['16:9', '9:16'] });
    expect(findTool('generate_video')).toBeDefined();
  });

  it('offers a directed session the skill tool next to the production tools', () => {
    const directed = names({ roots: [], media: true, host: false, skills: true, production: true });
    expect(directed).toContain('skill');
    expect(directed).toContain('production_storyboard');
    expect(names({ roots: [], media: true, host: false, production: true })).not.toContain('skill');
  });

  it('offers a Studio session the generation tools and nothing else, whatever else is on', () => {
    const everything = {
      studio: true,
      roots: ['/repo'],
      media: true,
      video: [publicVideoModel('gemini-omni-1.1-flash')],
      host: true,
      explore: true,
      browser: true,
      screen: true,
      simulator: true,
      model: true,
      memory: true,
      skills: true,
      web: true,
      ask: true,
      mcp: [mcpSchema],
      mcpServers: true,
      pullRequest: true,
    };
    expect(names(everything)).toEqual(
      offeredMediaToolNames({ media: true, video: [publicVideoModel('gemini-omni-1.1-flash')] })
    );
    expect(names({ ...everything, video: [] })).toEqual(offeredMediaToolNames({ media: true }));
    // Signed out there is nothing to generate with, and nothing else takes its place.
    expect(names({ ...everything, media: false })).toEqual([]);
  });

  it('keeps MCP tools when every built-in family is off', () => {
    // A signed-out user with no folder and no project still gets the servers they configured:
    // an MCP server is theirs, and none of the other three preconditions is about it.
    expect(names({ roots: [], media: false, host: false, mcp: [mcpSchema] })).toEqual([
      'todo_write',
      'orchestrator_label',
      'mcp__notion_search',
    ]);
  });

  it('drops each family independently', () => {
    expect(names({ roots: [], media: true, host: true, mcp: [mcpSchema] })).not.toContain('bash_execute');
    expect(names({ roots: ['/tmp'], media: false, host: true, mcp: [mcpSchema] })).not.toContain('generate_image');
    expect(names({ roots: ['/tmp'], media: true, host: false, mcp: [mcpSchema] })).not.toContain('session_spawn');
    expect(names({ roots: ['/tmp'], media: true, host: true })).not.toContain('mcp__notion_search');
  });

  it('declares the suggestion tools only to a project session with a user present', () => {
    const revising = ['session_suggestion_update', 'session_suggestion_dismiss'];
    expect(names({ roots: [], media: false, host: true, ask: true })).toEqual(expect.arrayContaining(revising));
    // A spawned session keeps the gated start, so it has no card for these to revise.
    expect(names({ roots: [], media: false, host: true, ask: false })).not.toContain(revising[0]);
    expect(names({ roots: [], media: false, host: false, ask: true })).not.toContain(revising[0]);
    // An attended spawned turn asks cards but still has no suggestion tray.
    const attended = names({ roots: [], media: false, host: true, ask: true, suggestions: false });
    expect(attended).toContain('request_directory');
    expect(attended).not.toContain(revising[0]);
    expect(findTool('session_suggestion_update')).toBeDefined();
    expect(findTool('session_suggestion_dismiss')).toBeDefined();
  });

  it('describes session_spawn as starting the agent at once when the session delegates', () => {
    const spawnDescription = (delegates: boolean) =>
      toolsForRequest({ roots: [], media: false, host: true, ask: true, suggestions: !delegates, delegates }).find(
        entry => entry.toolSchema.name === 'session_spawn'
      )?.toolSchema.description ?? '';

    const delegated = spawnDescription(true);
    expect(delegated).toContain('STARTS it at once');
    expect(delegated).toContain('its own git worktree');
    expect(delegated).not.toContain('only SUGGESTS');
    expect(spawnDescription(false)).toContain('only SUGGESTS');
  });

  it('offers quest_complete only to a session that orchestrates agents', () => {
    const names = (delegates: boolean) =>
      toolsForRequest({ roots: [], media: false, host: true, ask: true, suggestions: !delegates, delegates }).map(
        entry => entry.toolSchema.name
      );

    expect(names(true)).toContain('quest_complete');
    expect(names(false)).not.toContain('quest_complete');
    expect(findTool('quest_complete')).toBeDefined();
  });

  it('offers the browser without a folder, a project or anything else', () => {
    // The browser rides on nothing: a Chat session with no grant at all still gets it.
    expect(names({ roots: [], media: false, host: false, browser: true })).toEqual(
      expect.arrayContaining(['browser_navigate', 'browser_click', 'browser_screenshot'])
    );
    // And widening it leaves the host family where it was.
    expect(names({ roots: [], media: false, host: false, browser: true })).not.toContain('session_spawn');
    expect(names({ roots: ['/tmp'], media: true, host: true })).not.toContain('browser_navigate');
  });

  it('offers screen_capture wherever the app can capture, folder or not', () => {
    expect(names({ roots: [], media: false, host: false, screen: true })).toContain('screen_capture');
    expect(names({ roots: ['/tmp'], media: true, host: true, browser: true })).not.toContain('screen_capture');
    expect(findTool('screen_capture')).toBeDefined();
  });

  it('offers the app_* tools beside screen capture only with a folder to launch from', () => {
    expect(names({ roots: ['/tmp'], media: false, host: false, screen: true })).toEqual(
      expect.arrayContaining(['app_launch', 'app_snapshot', 'app_click', 'app_type', 'app_screenshot', 'app_close'])
    );
    expect(names({ roots: [], media: false, host: false, screen: true })).not.toContain('app_launch');
    expect(names({ roots: ['/tmp'], media: false, host: false })).not.toContain('app_launch');
    expect(findTool('app_click')).toBeDefined();
  });

  it('offers explore only beside the local tools', () => {
    expect(names({ roots: ['/tmp'], media: false, host: false, explore: true })).toContain('explore');
    expect(names({ roots: [], media: false, host: false, explore: true })).not.toContain('explore');
    expect(names({ roots: ['/tmp'], media: false, host: false })).not.toContain('explore');
    expect(findTool('explore')).toBeDefined();
  });

  it('declares no tool twice, whatever a server contributed', () => {
    const declared = names({ roots: ['/tmp'], media: true, host: true, mcp: [mcpSchema] });
    expect(new Set(declared).size).toBe(declared.length);
  });

  it('resolves built-ins but never an MCP name, which ChatService owns', () => {
    expect(findTool('bash_execute')).toBeDefined();
    expect(findTool('session_spawn')).toBeDefined();
    expect(findTool('generate_image')).toBeDefined();
    // The MCP registry is the manager's; a declared MCP schema must not become findable here,
    // or the built-ins-first lookup in ChatService would be resolving MCP tools by accident.
    expect(findTool('mcp__notion_search')).toBeUndefined();
  });

  describe('editing tools by model', () => {
    const edit = ['file_edit', 'file_write'];

    it('offers GPT models apply_patch instead of file_edit and file_write', () => {
      const declared = names({ roots: ['/tmp'], media: false, host: false, modelId: 'gpt-5' });
      expect(declared).toContain('apply_patch');
      for (const name of edit) expect(declared).not.toContain(name);
    });

    it('keeps file_edit and file_write, and no apply_patch, for gpt-4, oss and non-GPT models', () => {
      for (const modelId of ['gpt-4o', 'gpt-oss-120b', 'claude-sonnet-5-5', 'gemini-3-flash', undefined]) {
        const declared = names({ roots: ['/tmp'], media: false, host: false, modelId });
        expect(declared, String(modelId)).toEqual(expect.arrayContaining(edit));
        expect(declared, String(modelId)).not.toContain('apply_patch');
      }
    });

    it('leaves the other local tools and explore alone', () => {
      const gpt = names({ roots: ['/tmp'], media: false, host: false, explore: true, modelId: 'gpt-5' });
      const other = names({ roots: ['/tmp'], media: false, host: false, explore: true, modelId: 'claude-sonnet-5-5' });
      const strip = (list: string[]) => list.filter(name => name !== 'apply_patch' && !edit.includes(name));
      expect(strip(gpt)).toEqual(strip(other));
      expect(gpt).toContain('explore');
    });

    it('offers no edit tool at all without a granted folder', () => {
      expect(names({ roots: [], media: false, host: false, modelId: 'gpt-5' })).toEqual([
        'todo_write',
        'orchestrator_label',
      ]);
    });

    it('finds every edit tool by name, and says which family a model was offered', () => {
      for (const name of ['apply_patch', ...edit]) expect(findTool(name)).toBeDefined();
      expect(isOfferedEditTool('apply_patch', true)).toBe(true);
      expect(isOfferedEditTool('apply_patch', false)).toBe(false);
      expect(isOfferedEditTool('file_edit', true)).toBe(false);
      expect(isOfferedEditTool('file_write', false)).toBe(true);
      expect(isOfferedEditTool('file_read', true)).toBe(true);
    });
  });

  // The provider caches tools as one prefix: a worker whose list is a prefix of its parent's reuses
  // the parent's warm cache, and sibling workers starting together share one write.
  it("declares a worker's tools as a prefix of its parent's, up to the per-session ones", () => {
    const shared = {
      roots: ['/tmp'],
      media: true,
      video: [publicVideoModel('gemini-omni-1.1-flash')],
      host: true,
      explore: true,
      browser: true,
      screen: true,
      memory: true,
      skills: true,
      web: true,
      mcp: [mcpSchema],
      mcpServers: true,
      pullRequest: true,
      spawnModelHint: null,
    };
    const parent = toolsForRequest({ ...shared, ask: true, suggestions: false, delegates: true });
    const worker = toolsForRequest({ ...shared, ask: false, structuredTask: true, managedDelegation: true });
    const perSession = new Set([
      'task_assess',
      'session_spawn',
      'quest_complete',
      'task_report',
      'ask_user',
      'request_directory',
      'loop',
      'set_session_pull_request',
      'mcp_add_server',
    ]);
    const firstPerSession = worker.findIndex(tool => perSession.has(tool.toolSchema.name));

    expect(firstPerSession).toBeGreaterThan(0);
    expect(JSON.stringify(worker.slice(0, firstPerSession))).toBe(JSON.stringify(parent.slice(0, firstPerSession)));
    expect(worker.slice(firstPerSession).every(tool => perSession.has(tool.toolSchema.name))).toBe(true);
    expect(
      parent
        .slice(firstPerSession)
        .every(tool => perSession.has(tool.toolSchema.name) || tool.toolSchema.name.startsWith('mcp_'))
    ).toBe(true);
  });

  it('offers isolation on session_spawn only to a session whose spawn reads it', () => {
    const base = { roots: ['/tmp'], media: false, host: true, explore: false, spawnModelHint: null };
    const spawnProperties = (tools: ReturnType<typeof toolsForRequest>) =>
      tools.find(tool => tool.toolSchema.name === 'session_spawn')?.toolSchema.parameters.properties ?? {};

    expect(spawnProperties(toolsForRequest({ ...base, ask: true, delegates: true }))).toHaveProperty('isolation');
    const managed = spawnProperties(toolsForRequest({ ...base, ask: false, managedDelegation: true }));
    expect(managed).toHaveProperty('contract');
    expect(managed).not.toHaveProperty('isolation');
  });

  it("lets a task_assess revision leave a contract's defaulted fields out", () => {
    const tools = toolsForRequest({
      roots: ['/tmp'],
      media: false,
      host: true,
      explore: false,
      ask: true,
      delegates: true,
    });
    const assess = tools.find(tool => tool.toolSchema.name === 'task_assess');
    const action = assess?.toolSchema.parameters.properties.action as { oneOf?: unknown[]; anyOf?: unknown[] };
    const variants = (action.oneOf ?? action.anyOf ?? []) as {
      properties: { kind: { const: string }; contract?: { required?: string[] } };
    }[];
    const revise = variants.find(variant => variant.properties.kind.const === 'revise');

    expect(revise?.properties.contract?.required?.sort()).toEqual(['acceptanceCriteria', 'outcome', 'role']);
  });
});

describe('offeredMediaToolNames', () => {
  const MEDIA = /^generate_/;

  it('names exactly the generation tools toolsForRequest declares for the same inputs', () => {
    const gemini = publicVideoModel('gemini-omni-1.1-flash');
    for (const options of [
      { media: false, video: [gemini] },
      { media: true, video: [] },
      { media: true, video: [gemini] },
    ]) {
      const declared = names({ roots: [], host: false, ...options }).filter(name => MEDIA.test(name));
      expect(offeredMediaToolNames(options)).toEqual(declared);
    }
  });
});
