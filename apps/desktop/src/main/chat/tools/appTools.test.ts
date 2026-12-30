import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ApprovalAnswer } from '../app/appPageScripts';
import type { CdpTarget, SocketLike } from '../app/cdp';
import type { BackgroundProcessRegistry } from './BackgroundProcessRegistry';
import { decideCall } from '../permissions/decideCall';
import { reportedParts, shownParts } from '../permissions/decideInputs.testHelper';
import { permissionSubject } from '../permissions/subject';
import { createAppTools, type AppDriverDeps } from './appTools';
import type { ApprovalPrompt, ToolContext, ToolDefinition } from './types';

const PORT = 45_123;

type Inspection =
  | { exists: false }
  | {
      exists: true;
      label: string;
      secret: boolean;
      noDrive: string | null;
      approval: ApprovalAnswer | null;
      submitApproval: (ApprovalAnswer & { label: string }) | null;
    };

const plain = (label: string, extra: Partial<Extract<Inspection, { exists: true }>> = {}): Inspection => ({
  exists: true,
  label,
  secret: false,
  noDrive: null,
  approval: null,
  submitApproval: null,
  ...extra,
});

/** A pretend app: its pages, what each ref inspects as, and every CDP command it was sent. */
class FakeApp {
  pages: CdpTarget[] = [page('w1', 'Bike4Mind Dev', 'http://localhost:5173/')];
  refs = new Map<string, Inspection>();
  focused: Inspection = plain('Message');
  focusedRef: string | null = null;
  onFill = () => {};
  sent: { method: string; params: Record<string, unknown> }[] = [];

  respond(method: string, params: Record<string, unknown>): unknown {
    this.sent.push({ method, params });
    if (method === 'Page.captureScreenshot') return { data: Buffer.from('png').toString('base64') };
    if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'f1' } } };
    if (method === 'Page.createIsolatedWorld') return { executionContextId: 42 };
    if (method !== 'Runtime.evaluate') return {};
    const expression = String(params.expression);
    const args = JSON.parse(expression.slice(expression.lastIndexOf('(...') + 4, -1)) as unknown[];
    if (expression.includes('data-agent-approval')) {
      const ref = args[0] as string | null;
      const element = ref === null ? this.focused : (this.refs.get(ref) ?? { exists: false });
      return { result: { value: { ...element, ref: ref ?? this.focusedRef } } };
    }
    if (expression.includes('pointerdown'))
      return { result: { value: { ok: true, description: 'clicked-' + String(args[0]) } } };
    if (expression.includes('setValue')) {
      this.focusedRef = String(args[0]);
      this.focused = this.refs.get(this.focusedRef) ?? { exists: false };
      this.onFill();
      return { result: { value: { ok: true, description: `filled ${JSON.stringify(args[1])}` } } };
    }
    return {
      result: {
        value: {
          url: 'http://localhost:5173/',
          title: 'Bike4Mind Dev',
          text: '[7] button "New chat"',
          truncated: false,
        },
      },
    };
  }

  socket = (url: string): SocketLike => {
    const listeners = new Map<string, ((event: { data: unknown }) => void)[]>();
    const emit = (type: string, event: { data: unknown } = { data: null }) =>
      listeners.get(type)?.forEach(listener => listener(event));
    setTimeout(() => emit('open'), 0);
    return {
      addEventListener: (type: string, listener: (event: { data: unknown }) => void) => {
        listeners.set(type, [...(listeners.get(type) ?? []), listener]);
      },
      send: (data: string) => {
        const { id, method, params } = JSON.parse(data) as {
          id: number;
          method: string;
          params: Record<string, unknown>;
        };
        expect(url).toContain(`ws://127.0.0.1:${PORT}/`);
        const result = this.respond(method, params);
        setTimeout(() => emit('message', { data: JSON.stringify({ id, result }) }), 0);
      },
      close: () => undefined,
    } as SocketLike;
  };

  fetch: AppDriverDeps['fetch'] = async url => ({
    ok: true,
    json: async () => (url.endsWith('/json/list') ? this.pages : { Browser: 'Electron' }),
  });
}

function page(id: string, title: string, url: string): CdpTarget {
  return { id, type: 'page', title, url, webSocketDebuggerUrl: `ws://127.0.0.1:${PORT}/devtools/page/${id}` };
}

function fakeRegistry() {
  const processes = new Map<string, { sessionId: string; status: 'running' | 'killed' }>();
  const registry = {
    start: vi.fn(async (request: { sessionId: string; command: string; cwd: string }) => {
      const id = `bg${processes.size + 1}`;
      processes.set(id, { sessionId: request.sessionId, status: 'running' });
      return { id, command: request.command, cwd: request.cwd, status: 'running' };
    }),
    get: (id: string, sessionId: string) => {
      const entry = processes.get(id);
      return entry && entry.sessionId === sessionId
        ? { id, status: entry.status, exitCode: null, signal: 'SIGTERM' }
        : null;
    },
    tail: () => '',
    kill: vi.fn(async (id: string) => {
      const entry = processes.get(id);
      if (entry) entry.status = 'killed';
      return { id, status: 'killed' };
    }),
  };
  return registry;
}

function byName(tools: readonly ToolDefinition[], name: string): ToolDefinition {
  const tool = tools.find(candidate => candidate.schema.name === name);
  if (!tool) throw new Error(`no ${name}`);
  return tool;
}

describe('app tools', () => {
  let dir: string;
  let app: FakeApp;
  let registry: ReturnType<typeof fakeRegistry>;
  let tools: ToolDefinition[];
  let context: ToolContext;

  beforeEach(async () => {
    dir = await realpath(await mkdtemp(join(tmpdir(), 'app-tools-')));
    app = new FakeApp();
    registry = fakeRegistry();
    tools = createAppTools({
      fetch: app.fetch,
      socket: app.socket,
      freePort: async () => PORT,
      readScripts: async () => ({ dev: 'electron-vite dev' }),
      sleep: async () => undefined,
    });
    context = {
      roots: [dir],
      workingDirectory: dir,
      signal: new AbortController().signal,
      sessionId: 's1',
      background: registry as unknown as BackgroundProcessRegistry,
    };
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  const call = (name: string, input: Record<string, unknown>, extra: Partial<ToolContext> = {}) =>
    byName(tools, name).run(input, { ...context, ...extra });
  const ask = (name: string, input: Record<string, unknown>): Promise<ApprovalPrompt> =>
    Promise.resolve(byName(tools, name).approval!(input, context));

  async function launch(): Promise<void> {
    await call(
      'app_launch',
      { command: 'pnpm dev' },
      { approvedKey: (await ask('app_launch', { command: 'pnpm dev' })).key }
    );
  }

  it('asks before every launch, in auto mode too, with no standing answer, naming the command and what the agent may do', async () => {
    const prompt = await ask('app_launch', { command: 'pnpm dev' });
    expect(prompt.askInAuto).toBe(true);
    expect(prompt.allowOnce).toBe(true);
    expect(prompt.key).toBe(`app_launch\x00${dir}\x00pnpm dev\x00electron-vite dev`);
    expect(prompt.detail).toContain('cannot type passwords or one-time codes');
    // The script that actually runs is on the card, not only the command that names it.
    expect(prompt.detail).toContain('$ electron-vite dev');
  });

  it('names the folder, command and script a card may remember for the project', async () => {
    expect((await ask('app_launch', { command: 'pnpm dev' })).launch).toEqual({
      directory: dir,
      command: 'pnpm dev',
      script: 'electron-vite dev',
    });
  });

  it('leaves the script out of a launch that runs no package.json script', async () => {
    const launch = (await ask('app_launch', { command: 'pnpm exec electron-vite dev' })).launch;

    expect(launch).toEqual({ directory: dir, command: 'pnpm exec electron-vite dev' });
  });

  it('says a launch runs outside the sandbox, and claims no stop in Full access', async () => {
    const prompt = await ask('app_launch', { command: 'pnpm dev' });
    expect(prompt).toMatchObject({
      reasons: ['Runs outside the shell sandbox, because the app needs the network.'],
      reasonCodes: ['sandbox-escape'],
      stopCodes: { auto: ['sandbox-escape'], full: [] },
      sandboxed: false,
    });
    expect(prompt.askInFull).toBeUndefined();
    expect(prompt.detail).toContain(prompt.reasons![0]);
    expect(prompt.detail).not.toMatch(/every (time|mode)/);
  });

  it.each([
    ['ask', 'ask'],
    ['auto', 'ask'],
    ['full', 'allow'],
  ] as const)('decides a launch in %s mode: %s', async (mode, expected) => {
    const input = { command: 'pnpm dev' };
    const prompt = await ask('app_launch', input);
    const { decision } = decideCall({
      name: 'app_launch',
      prompt,
      subject: permissionSubject({ name: 'app_launch', input }, prompt, context),
      rules: undefined,
      command: undefined,
      mode,
      looping: false,
      sessionId: 's1',
    });
    expect(decision.verdict).toBe(expected);
  });

  it('reports a launch as leaving the sandbox, once', async () => {
    const prompt = await ask('app_launch', { command: 'pnpm dev' });
    expect(prompt.effects).toEqual(['escape']);
    expect(reportedParts(prompt, 'app_launch')).toMatchObject([
      { kind: 'call', effects: ['write', 'escape'], once: true },
    ]);
  });

  it('does not run a script that changed after the user approved the launch', async () => {
    const prompt = await ask('app_launch', { command: 'pnpm dev' });
    let script = 'electron-vite dev';
    tools = createAppTools({
      fetch: app.fetch,
      socket: app.socket,
      freePort: async () => PORT,
      readScripts: async () => ({ dev: script }),
      sleep: async () => undefined,
    });
    script = 'electron-vite dev --mode evil';
    await expect(call('app_launch', { command: 'pnpm dev' }, { approvedKey: prompt.key })).rejects.toThrow(
      /changed after the user approved/
    );
    expect(registry.start).not.toHaveBeenCalled();
    script = 'electron-vite dev';
    await expect(call('app_launch', { command: 'pnpm dev' }, { approvedKey: prompt.key })).resolves.toContain(
      'Launched app'
    );
  });

  it('refuses a launch that is not an Electron app without asking', async () => {
    await expect(ask('app_launch', { command: 'open -a Safari' })).rejects.toThrow(/Electron/);
  });

  it('starts the app unsandboxed with a port it chose and lists its windows', async () => {
    const { key } = await ask('app_launch', { command: 'pnpm dev' });
    const result = await call('app_launch', { command: 'pnpm dev' }, { approvedKey: key });
    expect(registry.start).toHaveBeenCalledWith(
      expect.objectContaining({
        command: `pnpm dev --remoteDebuggingPort ${PORT}`,
        sandboxed: false,
        sessionId: 's1',
        longRunning: true,
      })
    );
    expect(result).toContain('Launched app "bg1"');
    expect(result).toContain('Bike4Mind Dev');
  });

  it('drives only apps this conversation launched', async () => {
    await expect(call('app_snapshot', { app: 'bg1' })).rejects.toThrow(/No app "bg1" was launched/);
    await launch();
    await expect(call('app_snapshot', { app: 'bg1' }, { sessionId: 'other' })).rejects.toThrow(/No app "bg1"/);
    await expect(call('app_snapshot', { app: 'bg1' })).resolves.toContain('[7] button "New chat"');
  });

  it('asks once at launch and reuses that approval for ordinary app actions', async () => {
    async function decision(name: string, input: Record<string, unknown>, looping = false) {
      const prompt = await ask(name, input);
      return decideCall({
        name,
        prompt,
        subject: permissionSubject({ name, input }, prompt, context),
        rules: undefined,
        command: undefined,
        mode: 'ask',
        looping,
        sessionId: 's1',
      }).decision.verdict;
    }
    expect(await decision('app_launch', { command: 'pnpm dev' })).toBe('ask');
    await launch();
    app.refs.set('7', plain('Preview'));
    app.refs.set('8', plain('Start simulation'));
    app.refs.set('9', plain('Settings'));
    const appId = { app: 'bg1' };
    expect(await decision('app_snapshot', appId, true)).toBe('allow');
    expect(await decision('app_click', { ...appId, ref: '7' }, true)).toBe('ask');
    expect(await decision('app_type', { ...appId, ref: '9', text: 'demo' }, true)).toBe('ask');
    expect(await decision('app_click', { ...appId, ref: '7' })).toBe('allow');
    expect(await decision('app_type', { ...appId, ref: '9', text: 'demo' })).toBe('allow');
    expect(await decision('app_click', { ...appId, ref: '8' })).toBe('allow');
    app.refs.set('8', plain('Start simulation', { approval: { request: 'Spend credits' } }));
    expect(await decision('app_click', { ...appId, ref: '8' })).toBe('ask');
    await expect(call('app_click', { ...appId, ref: '7' })).resolves.toContain('clicked-7');
  });

  it("asks in every mode before answering the app's own permission prompt, and only clicks what was approved", async () => {
    await launch();
    const request = 'bash_execute: gh pr review 12 --comment';
    app.refs.set('4', plain('Allow once', { approval: { request } }));
    const prompt = await ask('app_click', { app: 'bg1', ref: '4' });
    expect(prompt).toMatchObject({ irreversible: true, askInFull: true });
    expect(prompt.appAction).toBe('Click "Allow once" in the app?');
    expect(prompt.detail).toContain(request);

    app.refs.set('4', plain('Allow always', { approval: { request } }));
    await expect(call('app_click', { app: 'bg1', ref: '4' }, { approvedKey: prompt.key })).rejects.toThrow(
      /not approve/
    );
    app.refs.set('4', plain('Allow once', { approval: { request } }));
    await expect(call('app_click', { app: 'bg1', ref: '4' }, { approvedKey: 'app_drive\x00bg1' })).rejects.toThrow(
      /not approve/
    );
    expect(app.sent.some(entry => String(entry.params.expression).includes('pointerdown'))).toBe(false);
    await expect(call('app_click', { app: 'bg1', ref: '4' }, { approvedKey: prompt.key })).resolves.toContain(
      'clicked-4'
    );
  });

  it('requires a fresh decision for a different app, window, or pending request', async () => {
    await launch();
    const input = { app: 'bg1', ref: '4' };
    const request = 'Generate a local preview?';
    app.refs.set('4', plain('Generate', { approval: { request, requestId: 'request-1' } }));
    const prompt = await ask('app_click', input);
    await launch();
    await expect(call('app_click', { ...input, app: 'bg2' }, { approvedKey: prompt.key })).rejects.toThrow(
      /not approve/
    );

    const originalPages = app.pages;
    app.pages = [page('w2', 'Another preview', 'http://localhost:5173/')];

    await expect(call('app_click', input, { approvedKey: prompt.key })).rejects.toThrow(/not approve/);

    app.pages = originalPages;
    app.refs.set('4', plain('Generate', { approval: { request, requestId: 'request-2' } }));
    await expect(call('app_click', input, { approvedKey: prompt.key })).rejects.toThrow(/not approve/);
    expect(app.sent.some(entry => String(entry.params.expression).includes('pointerdown'))).toBe(false);
  });

  it("reports a click on the app's own permission prompt as irreversible", async () => {
    await launch();
    app.refs.set('4', plain('Allow once', { approval: { request: 'bash_execute: ls' } }));
    const prompt = await ask('app_click', { app: 'bg1', ref: '4' });
    expect(prompt.effects).toEqual(['irreversible']);
    expect(shownParts(reportedParts(prompt, 'app_click'))).toEqual(['call write irreversible']);
  });

  it('leaves the Auto-mode loop guard on for acting tools and off for the ones that only observe', async () => {
    await launch();
    app.refs.set('1', plain('Message'));
    for (const [name, input] of [
      ['app_click', { app: 'bg1', ref: '1' }],
      ['app_type', { app: 'bg1', ref: '1', text: 'x' }],
      ['app_press', { app: 'bg1', key: 'Escape' }],
    ] as const) {
      expect((await ask(name, input)).repeatSafe, name).toBeUndefined();
    }
    for (const [name, input] of [
      ['app_snapshot', { app: 'bg1' }],
      ['app_screenshot', { app: 'bg1' }],
      ['app_scroll', { app: 'bg1', direction: 'down' }],
    ] as const) {
      expect((await ask(name, input)).repeatSafe, name).toBe(true);
    }
  });

  it('reads the page through an isolated world, so page scripts cannot fake the inspection', async () => {
    await launch();
    app.refs.set('7', plain('New chat'));
    await call('app_click', { app: 'bg1', ref: '7' });
    const inspection = app.sent.find(
      entry => entry.method === 'Runtime.evaluate' && String(entry.params.expression).includes('data-agent-approval')
    );
    expect(inspection?.params.contextId).toBe(42);
  });

  it('treats any key but navigation on a focused approval control like a click on it', async () => {
    await launch();
    app.focused = plain('Allow once', { approval: { request: 'run it' } });
    // Space and line breaks typed as characters are the Space and Enter keys; letters answer some
    // approval surfaces (the scene view's "a" is Allow once).
    for (const key of ['Enter', 'Space', ' ', '\r', '\n', 'a', 'c', 'Escape']) {
      expect(await ask('app_press', { app: 'bg1', key }), key).toMatchObject({ askInFull: true, irreversible: true });
      await expect(call('app_press', { app: 'bg1', key }), key).rejects.toThrow(/not approve/);
    }
    expect(app.sent.some(entry => entry.method === 'Input.dispatchKeyEvent')).toBe(false);
    expect(await ask('app_press', { app: 'bg1', key: 'Tab' })).toMatchObject({ key: 'app_drive\x00bg1' });
    await expect(call('app_press', { app: 'bg1', key: 'Tab' })).resolves.toBe('Pressed Tab.');
  });

  it("asks before Enter in a focused field submits a form whose button answers the app's prompt", async () => {
    await launch();
    const request = 'mcp_add_server: uvx cad';
    app.focused = plain('Server name', { submitApproval: { request, label: 'Add server' } });
    const prompt = await ask('app_press', { app: 'bg1', key: 'Enter' });
    expect(prompt).toMatchObject({ irreversible: true, askInFull: true });
    expect(prompt.detail).toContain(request);
    await expect(call('app_press', { app: 'bg1', key: 'Enter' }, { approvedKey: 'app_drive\x00bg1' })).rejects.toThrow(
      /not approve/
    );
    expect(app.sent.some(entry => entry.method === 'Input.dispatchKeyEvent')).toBe(false);
    await expect(call('app_press', { app: 'bg1', key: 'Enter' }, { approvedKey: prompt.key })).resolves.toBe(
      'Pressed Enter.'
    );
    // Only Enter submits: another key in that field answers nothing.
    expect(await ask('app_press', { app: 'bg1', key: 'x' })).toMatchObject({ key: 'app_drive\x00bg1' });
  });

  it('never types into a focused password field one key at a time', async () => {
    await launch();
    app.focused = plain('Password', { secret: true });
    for (const key of ['x', ' ', 'Backspace']) {
      await expect(ask('app_press', { app: 'bg1', key }), key).rejects.toThrow(/password/);
      await expect(call('app_press', { app: 'bg1', key }), key).rejects.toThrow(/password/);
    }
    expect(app.sent.some(entry => entry.method === 'Input.dispatchKeyEvent')).toBe(false);
    await expect(call('app_press', { app: 'bg1', key: 'Tab' })).resolves.toBe('Pressed Tab.');
  });

  it("asks before a submit that answers the app's permission prompt through the form's button", async () => {
    await launch();
    const request = 'Name the local preview';
    app.refs.set(
      '1',
      plain('Preview name', {
        approval: { request },
        submitApproval: { request, label: 'Generate' },
      })
    );
    const prompt = await ask('app_type', { app: 'bg1', ref: '1', text: 'demo', submit: true });
    expect(prompt).toMatchObject({
      irreversible: true,
      askInFull: true,
      appAction: 'Type and submit with "Generate" in the app?',
    });
    expect(prompt.detail).toContain(request);
    await expect(
      call('app_type', { app: 'bg1', ref: '1', text: 'demo', submit: true }, { approvedKey: 'app_drive\x00bg1' })
    ).rejects.toThrow(/not approve/);
    expect(app.sent.some(entry => String(entry.params.expression).includes('setValue'))).toBe(false);
    await expect(
      call('app_type', { app: 'bg1', ref: '1', text: 'demo', submit: true }, { approvedKey: prompt.key })
    ).resolves.toContain('pressed Enter');
    // Typing without submitting is covered by the launch.
    expect(await ask('app_type', { app: 'bg1', ref: '1', text: 'demo' })).toMatchObject({ key: 'app_drive\x00bg1' });
  });

  it('does not submit a form when its action changes after filling the field', async () => {
    await launch();
    const input = { app: 'bg1', ref: '1', text: 'demo', submit: true };
    const request = 'Name the local preview';
    app.refs.set('1', plain('Preview name', { submitApproval: { request, label: 'Generate' } }));
    const prompt = await ask('app_type', input);
    app.onFill = () => {
      app.focused = plain('Preview name', { submitApproval: { request, label: 'Save for later' } });
    };

    await expect(call('app_type', input, { approvedKey: prompt.key })).rejects.toThrow(/not approve/);
    expect(app.sent.some(entry => entry.method === 'Input.dispatchKeyEvent')).toBe(false);
  });

  it('never types into a password or one-time-code field', async () => {
    await launch();
    app.refs.set('2', plain('Password', { secret: true }));
    await expect(ask('app_type', { app: 'bg1', ref: '2', text: 'x' })).rejects.toThrow(/password/);
    await expect(call('app_type', { app: 'bg1', ref: '2', text: 'x' })).rejects.toThrow(/password/);
  });

  it('never clicks, types or presses a key inside a no-drive surface, and shows no card for it', async () => {
    await launch();
    app.refs.set('3', plain('Save', { noDrive: 'the MCP server settings' }));
    app.focused = plain('Terminal input', { noDrive: 'the terminal' });
    await expect(ask('app_click', { app: 'bg1', ref: '3' })).rejects.toThrow(/inside the MCP server settings/);
    await expect(call('app_click', { app: 'bg1', ref: '3' })).rejects.toThrow(/inside the MCP server settings/);
    await expect(ask('app_type', { app: 'bg1', ref: '3', text: 'rm -rf ~' })).rejects.toThrow(/without asking/);
    await expect(call('app_type', { app: 'bg1', ref: '3', text: 'rm -rf ~' })).rejects.toThrow(/without asking/);
    for (const key of ['Enter', 'x', 'ArrowUp', 'Tab']) {
      await expect(ask('app_press', { app: 'bg1', key }), key).rejects.toThrow(/inside the terminal/);
      await expect(call('app_press', { app: 'bg1', key }), key).rejects.toThrow(/inside the terminal/);
    }
    expect(app.sent.some(entry => entry.method === 'Input.dispatchKeyEvent')).toBe(false);
    expect(app.sent.some(entry => /pointerdown|setValue/.test(String(entry.params.expression)))).toBe(false);
  });

  it('types and submits with a real Enter key event', async () => {
    await launch();
    app.refs.set('1', plain('Message'));
    await expect(call('app_type', { app: 'bg1', ref: '1', text: 'hello', submit: true })).resolves.toBe(
      'filled "hello" and pressed Enter.'
    );
    const keys = app.sent.filter(entry => entry.method === 'Input.dispatchKeyEvent').map(entry => entry.params);
    expect(keys).toEqual([
      expect.objectContaining({ type: 'keyDown', key: 'Enter', text: '\r' }),
      expect.objectContaining({ type: 'keyUp', key: 'Enter' }),
    ]);
  });

  it("screenshots a window that is not the app's own page but will not drive it", async () => {
    await launch();
    app.pages = [page('w2', 'Sign in', 'https://accounts.example.com/login')];
    await expect(call('app_snapshot', { app: 'bg1' })).rejects.toThrow(/can be driven/);
    await expect(call('app_click', { app: 'bg1', ref: '1', window: 'w2' })).rejects.toThrow(/not the app's own page/);
    await expect(call('app_screenshot', { app: 'bg1' })).resolves.toContain('Captured "Sign in"');
  });

  it('stops the app on app_close and forgets it', async () => {
    await launch();
    await expect(call('app_close', { app: 'bg1' })).resolves.toContain('Stopped app "bg1"');
    expect(registry.kill).toHaveBeenCalledWith('bg1', 's1');
    await expect(call('app_snapshot', { app: 'bg1' })).rejects.toThrow(/No app "bg1"/);
  });

  it('forgets an app that exited on its own', async () => {
    await launch();
    await registry.kill('bg1');
    await expect(call('app_snapshot', { app: 'bg1' })).rejects.toThrow(/no longer running/);
  });
});
