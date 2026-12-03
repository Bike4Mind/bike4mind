import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CdpTarget, SocketLike } from '../app/cdp';
import type { BackgroundProcessRegistry } from './BackgroundProcessRegistry';
import { createAppTools, type AppDriverDeps } from './appTools';
import type { ApprovalPrompt, ToolContext, ToolDefinition } from './types';

const PORT = 45_123;

type Inspection =
  { exists: false } | { exists: true; label: string; secret: boolean; approval: { request: string } | null };

/** A pretend app: its pages, what each ref inspects as, and every CDP command it was sent. */
class FakeApp {
  pages: CdpTarget[] = [page('w1', 'Bike4Mind Dev', 'http://localhost:5173/')];
  refs = new Map<string, Inspection>();
  focused: Inspection = { exists: true, label: 'Message', secret: false, approval: null };
  sent: { method: string; params: Record<string, unknown> }[] = [];

  respond(method: string, params: Record<string, unknown>): unknown {
    this.sent.push({ method, params });
    if (method === 'Page.captureScreenshot') return { data: Buffer.from('png').toString('base64') };
    if (method !== 'Runtime.evaluate') return {};
    const expression = String(params.expression);
    const args = JSON.parse(expression.slice(expression.lastIndexOf('(...') + 4, -1)) as unknown[];
    if (expression.includes('data-agent-approval')) {
      const ref = args[0] as string | null;
      return { result: { value: ref === null ? this.focused : (this.refs.get(ref) ?? { exists: false }) } };
    }
    if (expression.includes('pointerdown'))
      return { result: { value: { ok: true, description: 'clicked-' + String(args[0]) } } };
    if (expression.includes('setValue'))
      return { result: { value: { ok: true, description: `filled ${JSON.stringify(args[1])}` } } };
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
      processes.set('bg1', { sessionId: request.sessionId, status: 'running' });
      return { id: 'bg1', command: request.command, cwd: request.cwd, status: 'running' };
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
    await call('app_launch', { command: 'pnpm dev' });
  }

  it('asks before every launch, in auto mode too, with no standing answer, naming the command and what the agent may do', async () => {
    const prompt = await ask('app_launch', { command: 'pnpm dev' });
    expect(prompt.askInAuto).toBe(true);
    expect(prompt.allowOnce).toBe(true);
    expect(prompt.key).toBe(`app_launch\x00${dir}\x00pnpm dev`);
    expect(prompt.detail).toContain('cannot type passwords or one-time codes');
  });

  it('refuses a launch that is not an Electron app without asking', async () => {
    await expect(ask('app_launch', { command: 'open -a Safari' })).rejects.toThrow(/Electron/);
  });

  it('starts the app unsandboxed with a port it chose and lists its windows', async () => {
    const result = await call('app_launch', { command: 'pnpm dev' });
    expect(registry.start).toHaveBeenCalledWith(
      expect.objectContaining({ command: `pnpm dev --remoteDebuggingPort ${PORT}`, sandboxed: false, sessionId: 's1' })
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

  it('follows the mode for an ordinary click, under one key per app', async () => {
    await launch();
    app.refs.set('7', { exists: true, label: 'New chat', secret: false, approval: null });
    const prompt = await ask('app_click', { app: 'bg1', ref: '7' });
    expect(prompt).toMatchObject({ key: 'app_drive\x00bg1', repeatSafe: true });
    expect(prompt.askInFull).toBeUndefined();
    await expect(call('app_click', { app: 'bg1', ref: '7' })).resolves.toContain('clicked-7');
  });

  it("asks in every mode before answering the app's own permission prompt, and only clicks what was approved", async () => {
    await launch();
    const request = 'bash_execute: gh pr review 12 --comment';
    app.refs.set('4', { exists: true, label: 'Allow once', secret: false, approval: { request } });
    const prompt = await ask('app_click', { app: 'bg1', ref: '4' });
    expect(prompt).toMatchObject({ irreversible: true, askInFull: true });
    expect(prompt.detail).toContain(request);

    await expect(call('app_click', { app: 'bg1', ref: '4' }, { approvedKey: 'app_drive\x00bg1' })).rejects.toThrow(
      /not approve/
    );
    expect(app.sent.some(entry => String(entry.params.expression).includes('pointerdown'))).toBe(false);
    await expect(call('app_click', { app: 'bg1', ref: '4' }, { approvedKey: prompt.key })).resolves.toContain(
      'clicked-4'
    );
  });

  it('treats Enter on a focused approval control like a click on it', async () => {
    await launch();
    app.focused = { exists: true, label: 'Allow once', secret: false, approval: { request: 'run it' } };
    expect(await ask('app_press', { app: 'bg1', key: 'Enter' })).toMatchObject({ askInFull: true });
    await expect(call('app_press', { app: 'bg1', key: 'Enter' })).rejects.toThrow(/not approve/);
    expect(await ask('app_press', { app: 'bg1', key: 'Escape' })).toMatchObject({ key: 'app_drive\x00bg1' });
  });

  it('never types into a password or one-time-code field', async () => {
    await launch();
    app.refs.set('2', { exists: true, label: 'Password', secret: true, approval: null });
    await expect(ask('app_type', { app: 'bg1', ref: '2', text: 'x' })).rejects.toThrow(/password/);
    await expect(call('app_type', { app: 'bg1', ref: '2', text: 'x' })).rejects.toThrow(/password/);
  });

  it('types and submits with a real Enter key event', async () => {
    await launch();
    app.refs.set('1', { exists: true, label: 'Message', secret: false, approval: null });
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
