import { describe, it, expect, vi, afterEach } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { LocalRuntime } from '@bike4mind/local-models';
import { B4mApiClient } from './b4mApiClient';
import { MODEL_TOOL_NAMES, type ModelToolsDeps } from './modelTools';
import { UnknownToolsetError, parseToolsets } from '@bike4mind/mcp-server';
import { stubCaller, surfaceFor } from '../test-utils/mcpSurface';
import {
  buildLocalMcpServer,
  buildMcpServer,
  buildStdioMcpServer,
  readCallerWithin,
  readOnlyNotice,
  resolveSurface,
} from './server';
import { TOOL_NAMES } from './tools';

describe('buildLocalMcpServer', () => {
  it('serves callable model tools and no resources or prompts', async () => {
    const runtime = {
      id: 'ollama:127.0.0.1:11500',
      kind: 'ollama',
      baseUrl: 'http://127.0.0.1:11500',
      capabilities: { canPull: true, canRemove: true, canInspect: true, reportsLoaded: true },
      list: vi.fn().mockResolvedValue([
        {
          name: 'qwen2.5:0.5b',
          sizeBytes: 1,
          quantization: 'Q4_K_M',
          family: 'qwen2',
          parameterSize: '494M',
          modifiedAt: '2026-10-01T00:00:00Z',
          capabilities: { tools: true, vision: false, thinking: false, embeddings: false, completion: true },
        },
      ]),
      loaded: vi.fn().mockResolvedValue([]),
    } as unknown as LocalRuntime;
    const deps: ModelToolsDeps = {
      hub: vi.fn(),
      ollamaRegistry: vi.fn(),
      libraryLayers: vi.fn(),
      resolveRuntime: async () => ({ runtime, source: 'env' }),
      defaultModel: async () => undefined,
      machine: async () => ({ unknown: 'not read in this test' }),
    };
    const server = buildLocalMcpServer({ version: '0.0.0' }, deps);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'test-client', version: '0.0.0' });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    const { tools } = await client.listTools();
    const result = await client.callTool({ name: 'models_list', arguments: {} });

    expect(tools.map(tool => tool.name)).toEqual([...MODEL_TOOL_NAMES]);
    expect(client.getServerCapabilities()).toEqual({ tools: { listChanged: true } });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({ models: [expect.objectContaining({ name: 'qwen2.5:0.5b' })] });
  });
});

const BASE = 'http://localhost:3000';
const KEYED = { baseURL: BASE, apiKey: 'b4m_live_key', version: '0.0.0' };
const STORED_LOGIN = { baseURL: BASE, version: '0.0.0' };

const connect = async (server: ReturnType<typeof buildMcpServer>) => {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test-client', version: '0.0.0' });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return client;
};

describe('buildMcpServer', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('lists the briefcase catalog ahead of the package prompts', async () => {
    vi.spyOn(B4mApiClient.prototype, 'getBriefcaseCatalog').mockResolvedValue({
      general: [{ id: 'a'.repeat(24), name: 'Summarize' }],
    });
    const client = await connect(buildMcpServer(KEYED, surfaceFor()));

    const { prompts } = await client.listPrompts();

    expect(prompts[0].title).toBe('Summarize');
  });

  it('lists exactly the default stdio surface: package tools, aliases and the CLI tools', async () => {
    const names = (await (await connect(buildMcpServer(KEYED, surfaceFor()))).listTools()).tools.map(t => t.name);

    expect(names.filter(n => !TOOL_NAMES.includes(n)).sort()).toMatchInlineSnapshot(`
      [
        "about_bike4mind",
        "fetch",
        "generate_image",
        "get_artifact",
        "get_live_artifact",
        "get_skill",
        "list_artifacts",
        "list_lakes",
        "list_live_artifact_comments",
        "list_live_artifacts",
        "list_notebooks",
        "list_public_models",
        "list_skills",
        "manage_live_artifact_share_link",
        "publish_artifact",
        "publish_live_artifact",
        "read_notebook",
        "reply_to_live_artifact_comment",
        "search",
        "search_knowledge_base",
        "search_lakes",
        "search_notebooks",
        "send_message",
        "stage_live_artifact_upload",
        "stop_job",
        "submit_skill_version",
        "unpublish_live_artifact",
        "update_live_artifact",
        "update_skill",
        "wait_for_job",
        "whats_new",
        "whoami",
      ]
    `);
    expect(names.filter(n => TOOL_NAMES.includes(n))).toEqual(TOOL_NAMES);
  });

  it('serves none of the CLI tools when --toolsets names fewer than the default set', async () => {
    stubCaller({ scopes: ['notebooks:read'] });
    const surface = await resolveSurface({ ...KEYED, toolsets: 'about' }, new B4mApiClient(BASE, undefined, 'x'));
    vi.restoreAllMocks();

    const names = (await (await connect(buildMcpServer(KEYED, surface))).listTools()).tools.map(t => t.name);

    expect(surface.cliTools).toBe(false);
    expect(names.filter(n => TOOL_NAMES.includes(n))).toEqual([]);
    expect(names.sort()).toEqual(['about_bike4mind', 'list_public_models', 'stop_job', 'wait_for_job', 'whats_new']);
  });

  it.each(['all', 'default,files'])('keeps the legacy schema once when --toolsets=%s', async toolsets => {
    stubCaller({ scopes: ['files:read'] });
    const surface = await resolveSurface({ ...KEYED, toolsets }, new B4mApiClient(BASE, undefined, KEYED.apiKey));
    const client = await connect(buildMcpServer(KEYED, surface));
    const { tools } = await client.listTools();

    expect(new Set(tools.map(tool => tool.name)).size).toBe(tools.length);
    expect(tools.find(tool => tool.name === 'get_file')?.inputSchema.properties).toHaveProperty('fileId');
    expect(tools.find(tool => tool.name === 'read_file')?.inputSchema.properties).toHaveProperty('file_id');
  });

  it('uses the shared schema when --toolsets selects files alone', async () => {
    stubCaller({ scopes: ['files:read'] });
    const surface = await resolveSurface(
      { ...KEYED, toolsets: 'files' },
      new B4mApiClient(BASE, undefined, KEYED.apiKey)
    );
    const client = await connect(buildMcpServer(KEYED, surface));
    const { tools } = await client.listTools();

    expect(tools.find(tool => tool.name === 'get_file')?.inputSchema.properties).toHaveProperty('file_id');
    expect(tools.map(tool => tool.name)).toEqual(['get_file', 'list_files', 'read_file', 'stop_job', 'wait_for_job']);
  });

  it('serves the notebook resource template once, from the package', async () => {
    const client = await connect(buildMcpServer(KEYED, surfaceFor()));

    const { resourceTemplates } = await client.listResourceTemplates();

    expect(resourceTemplates.filter(t => t.uriTemplate === 'b4m://notebook/{id}')).toHaveLength(1);
  });
});

describe('resolveSurface', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('refuses an unknown toolset before any request', async () => {
    const fetchMock = stubCaller();

    await expect(
      resolveSurface({ ...KEYED, toolsets: 'notebooks,nope' }, new B4mApiClient(BASE, undefined, 'b4m_live_key'))
    ).rejects.toThrow(UnknownToolsetError);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("takes an API key's scopes from the header and never narrows it", async () => {
    stubCaller({ status: 403, scopes: ['notebooks:read', 'files:read'] });

    const surface = await resolveSurface(KEYED, new B4mApiClient(BASE, undefined, 'b4m_live_key'));

    expect(surface.readOnly).toBe(false);
    expect(surface.ctx.scopes).toEqual(['notebooks:read', 'files:read']);
    expect(surface.ctx.toolsets).toEqual(parseToolsets(undefined));
  });

  it('serves a stored login that is not an admin in full', async () => {
    stubCaller({ isAdmin: false });

    const surface = await resolveSurface({ ...STORED_LOGIN, toolsets: 'all' }, new B4mApiClient(BASE));

    expect(surface.readOnly).toBe(false);
    expect(surface.ctx.toolsets).toEqual(parseToolsets('all'));
    expect(surface.ctx.scopes).toBe('all');
  });

  it.each([
    ['an admin', { isAdmin: true }],
    ['an older server that does not say', {}],
    ['a failed read', new Error('offline')],
  ] as const)('narrows a stored login to the read-only toolsets for %s', async (_name, me) => {
    stubCaller(me);

    const surface = await resolveSurface({ ...STORED_LOGIN, toolsets: 'all' }, new B4mApiClient(BASE));

    expect(surface.readOnly).toBe(true);
    expect([...surface.ctx.toolsets].sort()).toEqual([
      'about',
      'account',
      'jobs',
      'lakes',
      'notebooks',
      'search_fetch',
    ]);
    expect(surface.withheld).toEqual(expect.arrayContaining(['chat', 'generate', 'live_artifacts', 'skills']));
  });
});

describe('readCallerWithin', () => {
  it('gives up within the budget when the read never settles and ignores the abort', async () => {
    const hanging = { call: vi.fn(() => new Promise<never>(() => {})) };
    const started = Date.now();

    await expect(readCallerWithin(hanging, 50)).resolves.toBeUndefined();
    expect(Date.now() - started).toBeLessThan(1000);
  });
});

describe('buildStdioMcpServer read-only session', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('lists only read-only tools and says how to get the rest', async () => {
    stubCaller({ isAdmin: true });
    const notice = vi.fn();
    const modelTools = { hub: vi.fn() } as unknown as ModelToolsDeps;
    const writeEntry = {
      name: 'example_create',
      title: 'Create an example',
      description: 'Create one example record.',
      method: 'POST',
      path: '/api/premium-example/items',
      requiredScopes: ['example:write'],
      params: [{ name: 'label', type: 'string', description: 'Label', required: true, in: 'body' }],
    };
    const manifest = vi.spyOn(B4mApiClient.prototype, 'getToolManifest').mockResolvedValue({ tools: [writeEntry] });
    const catalog = vi.spyOn(B4mApiClient.prototype, 'getSolverCatalog').mockResolvedValue({
      family: { familyIds: ['maxcut'], solverIds: ['greedy'] },
      scheduling: { solverIds: ['greedy'] },
      defaultSolverIds: ['greedy'],
      limits: { maxSolversPerRequest: 4, defaultTimeoutMs: 5000, maxTimeoutMs: 15000, maxTotalBudgetMs: 20000 },
    });
    vi.spyOn(B4mApiClient.prototype, 'getOwnKeyScopes').mockResolvedValue(undefined);

    const server = await buildStdioMcpServer(STORED_LOGIN, modelTools, notice);
    const { tools } = await (await connect(server)).listTools();

    const names = tools.map(t => t.name);
    expect(names).toEqual(expect.arrayContaining(['search_notebooks', 'wait_for_job', ...MODEL_TOOL_NAMES]));
    expect(names.filter(n => TOOL_NAMES.includes(n))).toEqual([]);
    // stop_job (the always-on jobs toolset) and the local model tools are the only writes left.
    const writes = tools.filter(t => !t.annotations?.readOnlyHint).map(t => t.name);
    expect(writes.sort()).toEqual(['models_pull', 'models_remove', 'stop_job']);
    expect(names).not.toContain('example_create');
    expect(manifest).not.toHaveBeenCalled();
    expect(catalog).not.toHaveBeenCalled();
    expect(notice).toHaveBeenCalledWith(expect.stringContaining('--api-key or set B4M_API_KEY'));
  });

  it('names stop_job as the one write the notice leaves', () => {
    expect(readOnlyNotice(surfaceFor('all', { readOnly: true }))).toMatch(/read-only tools only, plus stop_job/);
  });
});

describe('package tools for a key holding a scope their routes also accept', () => {
  it.each([
    ['ai:generate', ['generate_image', 'send_message']],
    ['notebooks:write', ['list_notebooks', 'search', 'search_knowledge_base', 'search_notebooks']],
    ['datalake:query', ['list_lakes', 'search_lakes']],
  ])('lists the package tools for a key that holds only %s', async (scope, tools) => {
    const client = await connect(buildMcpServer(KEYED, surfaceFor([scope])));
    const names = (await client.listTools()).tools.map(t => t.name).filter(n => !TOOL_NAMES.includes(n));
    // Every scope-free package tool is listed too; these are the scoped ones.
    const free = ['about_bike4mind', 'list_public_models', 'stop_job', 'wait_for_job', 'whats_new', 'whoami'];
    expect(names.filter(n => !free.includes(n)).sort()).toEqual(tools);
  });
});

describe('buildStdioMcpServer with --toolsets narrower than the default set', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('adds no solver, manifest or local model tools', async () => {
    stubCaller({ scopes: ['notebooks:read'] });
    const manifest = vi.spyOn(B4mApiClient.prototype, 'getToolManifest');
    const catalog = vi.spyOn(B4mApiClient.prototype, 'getSolverCatalog');
    const modelTools = { hub: vi.fn() } as unknown as ModelToolsDeps;

    const server = await buildStdioMcpServer({ ...KEYED, toolsets: 'notebooks' }, modelTools);
    const names = (await (await connect(server)).listTools()).tools.map(t => t.name).sort();

    expect(names).toEqual([
      'get_artifact',
      'list_artifacts',
      'list_notebooks',
      'read_notebook',
      'search_knowledge_base',
      'search_notebooks',
      'stop_job',
      'wait_for_job',
    ]);
    expect(manifest).not.toHaveBeenCalled();
    expect(catalog).not.toHaveBeenCalled();
  });
});

describe('restrictToolsToKeyScopes', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  /** The CLI's own tools a key with these scopes sees; the package filters its tools by the same scopes. */
  async function listedTools(scopes: readonly string[] | 'all') {
    const client = await connect(buildMcpServer(KEYED, surfaceFor(scopes)));
    return (await client.listTools()).tools.map(t => t.name).filter(n => TOOL_NAMES.includes(n));
  }

  it('lists the function tools alone for a key that holds only functions:invoke', async () => {
    expect(await listedTools(['functions:invoke'])).toEqual(['list_functions', 'call_function']);
  });

  it('lists a tool for each scope the key holds', async () => {
    const names = await listedTools(['functions:invoke', 'notebooks:read']);
    expect(names).toEqual(expect.arrayContaining(['list_functions', 'call_function', 'get_notebook']));
    expect(names).not.toContain('create_notebook');
  });

  it.each([
    ['notebooks:write', ['get_notebook']],
    ['ai:generate', ['get_file']],
    ['bob:run', ['bob_read_site', 'get_bob_report', 'list_bob_reports', 'bob_runs_left']],
  ])('keeps the read tools listed for a key that holds only %s', async (scope, tools) => {
    expect(await listedTools([scope])).toEqual(expect.arrayContaining(tools));
  });

  it('lists discover_lakes but not the follow writes for a key that holds only datalake:read', async () => {
    const names = await listedTools(['datalake:read']);
    expect(names).toContain('discover_lakes');
    expect(names).not.toContain('follow_lake');
    expect(names).not.toContain('move_research_site');
    expect(await listedTools(['datalake:write'])).toEqual(
      expect.arrayContaining(['discover_lakes', 'follow_lake', 'unfollow_lake', 'move_research_site'])
    );
  });

  it('hides the project read tools from a key that holds only projects:write', async () => {
    const names = await listedTools(['projects:write']);
    expect(names).not.toContain('list_projects');
    expect(names).not.toContain('get_project');
    expect(names).toContain('create_project');
  });

  it.each([['files:write'], ['ai:generate']])('hides list_files from a key that holds only %s', async scope => {
    expect(await listedTools([scope])).not.toContain('list_files');
  });

  it('hides get_file from a key that holds only files:write', async () => {
    expect(await listedTools(['files:write'])).not.toContain('get_file');
  });

  it('lists only the Bob tools for a key that holds only admin:*', async () => {
    expect((await listedTools(['admin:*'])).sort()).toEqual(
      [
        'bob_compare_sites',
        'bob_read_site',
        'bob_recheck',
        'bob_runs_left',
        'get_bob_comparison',
        'get_bob_report',
        'list_bob_reports',
      ].sort()
    );
  });

  it.each([
    ['unknown or keyless scopes', 'all'],
    ['an unidentified key', []],
  ] as const)('lists every tool for %s', async (_name, scopes) => {
    expect(await listedTools(scopes)).toEqual(TOOL_NAMES);
  });
});
