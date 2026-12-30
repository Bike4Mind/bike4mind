import { readFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { z } from 'zod';
import { INSPECT_REF, type ApprovalAnswer, type RefInspection } from '../app/appPageScripts';
import { CdpSession, listPages, portAnswers, type CdpTarget, type FetchLike, type SocketFactory } from '../app/cdp';
import { isDrivableUrl, planLaunch, type PackageScripts } from '../app/launchCommand';
import {
  CLICK_REF,
  FILL_REF,
  pageCall,
  SCROLL_PAGE,
  SNAPSHOT_PAGE,
  type ElementOutcome,
  type ScrollTarget,
} from '../browser/pageScripts';
import type { BackgroundProcessRegistry } from './BackgroundProcessRegistry';
import { describeStatus } from './backgroundTools';
import { doubleWrapRefusal, refusalReason, resolveCwd, SHELL_DESCRIPTION_HINT } from './shellTools';
import { showImage } from './toolImages';
import {
  capOutput,
  optionalNumber,
  requireString,
  type ApprovalPrompt,
  type ToolContext,
  type ToolDefinition,
} from './types';

/**
 * The app_* tools: start an Electron app and drive its windows over the Chrome DevTools Protocol.
 *
 * The boundary is the process, not the page: only an app this conversation started with app_launch
 * can be driven, on a loopback port the tool picked, and it dies with the conversation's other
 * background processes (BackgroundProcessRegistry). Inside it, only the app's own pages take
 * clicks and typing (isDrivableUrl), never a password or one-time-code field, and a click that
 * answers the app's own permission prompt is asked of the user in every mode.
 */

export const APP_LAUNCH_TOOL_NAME = 'app_launch';

const APP_APPROVAL_PREFIX = 'app_approval\x00';

const DEFAULT_WAIT_SECONDS = 120;
const MAX_WAIT_SECONDS = 300;
const POLL_MS = 500;
const LIST_TIMEOUT_MS = 10_000;
const DEFAULT_SNAPSHOT_CHARS = 12_000;
const MAX_SNAPSHOT_CHARS = 30_000;
const OUTPUT_TAIL_CHARS = 4_000;

type LaunchedApp = { id: string; sessionId: string; port: number; cwd: string; command: string };

export interface AppDriverDeps {
  fetch: FetchLike;
  socket?: SocketFactory;
  freePort(): Promise<number>;
  readScripts(cwd: string): Promise<PackageScripts | null>;
  sleep(ms: number): Promise<void>;
}

const packageSchema = z.object({ scripts: z.record(z.string(), z.string()).optional() });

async function readScripts(cwd: string): Promise<PackageScripts | null> {
  try {
    return packageSchema.parse(JSON.parse(await readFile(join(cwd, 'package.json'), 'utf8'))).scripts ?? null;
  } catch {
    return null;
  }
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      server.close(() => (port ? resolve(port) : reject(new Error('No free port for the app.'))));
    });
  });
}

const DEFAULT_DEPS: AppDriverDeps = {
  fetch: (url, init) => fetch(url, init),
  freePort,
  readScripts,
  sleep: ms => new Promise(resolve => setTimeout(resolve, ms)),
};

function requireRegistry(context: ToolContext): BackgroundProcessRegistry {
  if (!context.background) throw new Error('Launching apps is not available in this build.');
  return context.background;
}

function requireSessionId(context: ToolContext): string {
  if (!context.sessionId) throw new Error('Launching an app needs a conversation to belong to.');
  return context.sessionId;
}

function optionalString(input: Record<string, unknown>, key: string): string | undefined {
  const value = input[key];
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

const KEYS: Readonly<Record<string, { code: string; keyCode: number; text?: string }>> = {
  Enter: { code: 'Enter', keyCode: 13, text: '\r' },
  Escape: { code: 'Escape', keyCode: 27 },
  Tab: { code: 'Tab', keyCode: 9 },
  Backspace: { code: 'Backspace', keyCode: 8 },
  Delete: { code: 'Delete', keyCode: 46 },
  ArrowUp: { code: 'ArrowUp', keyCode: 38 },
  ArrowDown: { code: 'ArrowDown', keyCode: 40 },
  ArrowLeft: { code: 'ArrowLeft', keyCode: 37 },
  ArrowRight: { code: 'ArrowRight', keyCode: 39 },
  PageUp: { code: 'PageUp', keyCode: 33 },
  PageDown: { code: 'PageDown', keyCode: 34 },
  Home: { code: 'Home', keyCode: 36 },
  End: { code: 'End', keyCode: 35 },
  Space: { code: 'Space', keyCode: 32, text: ' ' },
};

/** Keys that only move focus or the view: they cannot answer a prompt or change a field's text. */
const NAVIGATION_KEYS = new Set([
  'Tab',
  'ArrowUp',
  'ArrowDown',
  'ArrowLeft',
  'ArrowRight',
  'PageUp',
  'PageDown',
  'Home',
  'End',
]);

/** The keys that put text in, or take it out of, the focused field. */
const EDITING_KEYS = new Set(['Space', 'Backspace', 'Delete']);

const LAUNCH_ESCAPE_REASON = 'Runs outside the shell sandbox, because the app needs the network.';

function windowLine(target: CdpTarget): string {
  const drivable = isDrivableUrl(target.url) ? '' : " (view only: not the app's own page)";
  return `  ${target.id}  ${target.title || '(untitled)'}  ${target.url}${drivable}`;
}

export function createAppTools(deps: AppDriverDeps = DEFAULT_DEPS): ToolDefinition[] {
  const launched = new WeakMap<BackgroundProcessRegistry, Map<string, LaunchedApp>>();

  function appsOf(registry: BackgroundProcessRegistry): Map<string, LaunchedApp> {
    let apps = launched.get(registry);
    if (!apps) {
      apps = new Map();
      launched.set(registry, apps);
    }
    return apps;
  }

  /** The app this conversation launched under `input.app`, still running; anything else is refused. */
  function requireApp(input: Record<string, unknown>, context: ToolContext): LaunchedApp {
    const registry = requireRegistry(context);
    const sessionId = requireSessionId(context);
    const id = requireString(input, 'app');
    const apps = appsOf(registry);
    const app = apps.get(id);
    if (!app || app.sessionId !== sessionId) {
      throw new Error(
        `No app "${id}" was launched in this conversation. Start one with app_launch; only apps started that way can be driven.`
      );
    }
    const info = registry.get(id, sessionId);
    if (!info || info.status !== 'running') {
      apps.delete(id);
      throw new Error(
        `The app "${id}" is no longer running (${info ? describeStatus(info) : 'gone'}). Launch it again.`
      );
    }
    return app;
  }

  async function pages(app: LaunchedApp): Promise<CdpTarget[]> {
    return listPages(app.port, deps.fetch, AbortSignal.timeout(LIST_TIMEOUT_MS)).catch((error: unknown) => {
      const reason = error instanceof Error ? error.message : String(error);
      throw new Error(
        `Could not list the app's windows (${reason}). If it is waiting on a system prompt (a keychain dialog, say), ask the user to answer it; do not try to answer it yourself.`
      );
    });
  }

  function pick(targets: readonly CdpTarget[], selector: string | undefined, drive: boolean): CdpTarget {
    if (targets.length === 0) throw new Error('The app has no window open yet. Wait a moment and try again.');
    const candidates = drive ? targets.filter(target => isDrivableUrl(target.url)) : targets;
    if (!selector) {
      if (candidates.length > 0) return candidates[0];
      throw new Error(
        ["None of the app's windows is its own page, so none can be driven:", ...targets.map(windowLine)].join('\n')
      );
    }
    const needle = selector.toLowerCase();
    const matches = targets.filter(target => target.id === selector || target.title.toLowerCase().includes(needle));
    if (matches.length !== 1) {
      throw new Error(
        [
          `${matches.length === 0 ? 'No' : matches.length} window(s) match "${selector}". Pass a window id:`,
          ...targets.map(windowLine),
        ].join('\n')
      );
    }
    if (drive && !isDrivableUrl(matches[0].url)) {
      throw new Error(
        `The window "${matches[0].title}" shows ${matches[0].url}, which is not the app's own page: it can be screenshotted, not driven.`
      );
    }
    return matches[0];
  }

  async function withPage<T>(
    app: LaunchedApp,
    selector: string | undefined,
    drive: boolean,
    work: (session: CdpSession, target: CdpTarget, all: CdpTarget[]) => Promise<T>
  ): Promise<T> {
    const all = await pages(app);
    const target = pick(all, selector, drive);
    const session = await CdpSession.open(target, app.port, deps.socket);
    try {
      return await work(session, target, all);
    } finally {
      session.close();
    }
  }

  function inspect(session: CdpSession, ref: string | null): Promise<RefInspection> {
    return session.evaluateIsolated<RefInspection>(pageCall(INSPECT_REF, ref));
  }

  const driveKey = (app: LaunchedApp): string => `app_drive\x00${app.id}`;
  const approvalKey = (app: LaunchedApp, target: CdpTarget, action: string, answer: Answer): string =>
    APP_APPROVAL_PREFIX + JSON.stringify([app.id, target.id, target.url, action, answer]);

  /**
   * `observes` marks a call that only reads the app (snapshot, screenshot, scroll); clicking, typing
   * and key presses leave it unset, so the Auto-mode loop guard still stops an agent stuck on them.
   */
  function drivePrompt(app: LaunchedApp, action: string, observes = false): ApprovalPrompt {
    return {
      detail: `${action} in the app started with \`${app.command}\`\n\nWhat the app shows goes to the model.`,
      key: driveKey(app),
      appLaunchApproval: true,
      alwaysCovers: 'seeing, clicking and typing in this app until it closes',
      ...(observes ? { repeatSafe: true as const } : {}),
    };
  }

  /** Asked in every mode and never remembered: this answers the driven app's own permission prompt. */
  function approvalPrompt(app: LaunchedApp, target: CdpTarget, action: string, answer: Answer): ApprovalPrompt {
    const appAction = `${action} ${JSON.stringify(answer.label)} in the app?`;
    return {
      appAction,
      detail: [appAction, answer.request].join('\n\n'),
      key: approvalKey(app, target, action, answer),
      irreversible: true,
      askInFull: true,
      effects: ['irreversible'],
    };
  }

  /** A click on ref `ref`, or a key on the focused element (`ref` null). */
  async function promptForActivation(
    input: Record<string, unknown>,
    context: ToolContext,
    ref: string | null,
    key: string | null
  ) {
    const app = requireApp(input, context);
    const action = key === null ? 'Click' : `Press ${key}`;
    return withPage(app, optionalString(input, 'window'), true, async (session, target) => {
      const found = await inspect(session, ref);
      if (ref !== null && !found.exists)
        throw new Error(`No element with ref ${ref} in that window. Take a new app_snapshot.`);
      if (!found.exists) return drivePrompt(app, action);
      assertDrivable(found);
      if (key !== null && found.secret && typesText(key)) throw new Error(SECRET_REFUSAL);
      const answer = answerOf(found, key);
      if (answer) return approvalPrompt(app, target, key === null ? action : `${action} on`, answer);
      return drivePrompt(app, action);
    });
  }

  /** A pending approval can only answer the control and request shown on its card. */
  function assertActivationApproved(
    app: LaunchedApp,
    target: CdpTarget,
    action: string,
    answer: Answer | null,
    context: ToolContext
  ): void {
    const approved = answer
      ? context.approvedKey === approvalKey(app, target, action, answer)
      : !context.approvedKey?.startsWith(APP_APPROVAL_PREFIX);
    if (!approved) throw new Error(UNAPPROVED_ANSWER);
  }

  const appProperty = { app: { type: 'string', description: 'The app id app_launch returned.' } };
  const windowProperty = {
    window: { type: 'string', description: "A window id or part of its title. Defaults to the app's first window." },
  };

  const appLaunch: ToolDefinition = {
    schema: {
      name: APP_LAUNCH_TOOL_NAME,
      description: [
        'Start an Electron app (a desktop app in this project, such as its dev build) so you can see and',
        'drive it with app_snapshot, app_click, app_type, app_press, app_scroll and app_screenshot.',
        'The command must run electron or electron-vite, directly or through a package.json script in',
        '`cwd` (`pnpm dev`, `pnpm exec electron-vite dev`, `npx electron .`); the tool adds a debugging',
        'port of its own, so leave any such flag out. It runs like bash_background, outside the shell',
        "sandbox because the app needs the network. Desktop applies the user's approval settings. Read its",
        'output with bash_output and stop it with app_close. The call waits until the app answers, then',
        'lists its windows. You cannot drive any app you did not start with this tool.',
      ].join('\n'),
      parameters: {
        type: 'object',
        properties: {
          command: {
            type: 'string',
            description: 'The command that starts the app, as typed at a prompt, run in `cwd`.',
          },
          cwd: { type: 'string', description: "Absolute path of the app's folder, inside a shared folder." },
          description: { type: 'string', description: SHELL_DESCRIPTION_HINT },
          wait_seconds: {
            type: 'number',
            description: `How long to wait for the app to start. Default ${DEFAULT_WAIT_SECONDS}, max ${MAX_WAIT_SECONDS}.`,
          },
        },
        required: ['command'],
        additionalProperties: false,
      },
    },

    async approval(input, context) {
      const command = requireString(input, 'command');
      const wrapped = doubleWrapRefusal(command);
      if (wrapped) throw new Error(wrapped);
      const refused = refusalReason(command);
      if (refused) throw new Error(`Refused: this command ${refused}. It was not run.`);
      const cwd = await resolveCwd(input, context.roots, context.workingDirectory);
      const plan = planLaunch(command, 0, await deps.readScripts(cwd));
      if (!plan.ok) throw new Error(plan.reason);
      const described = optionalString(input, 'description');
      return {
        detail: [
          `$ ${command}\n\nin ${cwd}`,
          // The script is what actually runs, and the agent may have just written it.
          ...(plan.script ? ['', `which runs the package.json script:\n$ ${plan.script}`] : []),
          '',
          LAUNCH_ESCAPE_REASON,
          '',
          "Keeps running until stopped. The agent can see, click and type in this app's own windows until it closes; it cannot type passwords or one-time codes, and approvals inside the app still come to you.",
        ].join('\n'),
        ...(described ? { summary: described } : {}),
        key: launchKey(cwd, command, plan.script),
        launch: { directory: cwd, command, ...(plan.script ? { script: plan.script } : {}) },
        // As an unsandboxed bash_background: the `escape` effect asks in Ask and Approve for me, runs in
        // Full access, and is covered by no ordinary allow rule (MODE_TABLE and COVER in permissions/decide.ts).
        reasons: [LAUNCH_ESCAPE_REASON],
        reasonCodes: ['sandbox-escape'],
        stopCodes: { auto: ['sandbox-escape'], full: [] },
        effects: ['escape'],
        askInAuto: true,
        sandboxed: false,
        // Each launch hands over a new app's windows, so no "Allow in this chat" covers the next one;
        // only "Allow in this project" does (`launch` above).
        allowOnce: true,
      };
    },

    async run(input, context) {
      const registry = requireRegistry(context);
      const sessionId = requireSessionId(context);
      const command = requireString(input, 'command');
      const cwd = await resolveCwd(input, context.roots, context.workingDirectory);
      const port = await deps.freePort();
      const plan = planLaunch(command, port, await deps.readScripts(cwd));
      if (!plan.ok) throw new Error(plan.reason);
      // The script is read again here: one changed since the card (a write in the same reply, say) is not what was approved.
      if (context.approvedKey !== launchKey(cwd, command, plan.script)) {
        throw new Error(
          'The package.json script changed after the user approved this launch, so it was not run. Call app_launch again so the user sees what it runs now.'
        );
      }

      const started = await registry.start({
        sessionId,
        command: plan.command,
        cwd,
        roots: context.roots,
        protectedPaths: context.protectedPaths ?? [],
        sandboxed: false,
        wakeOnExit: true,
        longRunning: true,
      });
      appsOf(registry).set(started.id, { id: started.id, sessionId, port, cwd, command });
      context.report?.label(`Launched ${command}`);

      const waitSeconds = Math.min(optionalNumber(input, 'wait_seconds') ?? DEFAULT_WAIT_SECONDS, MAX_WAIT_SECONDS);
      const deadline = Date.now() + waitSeconds * 1000;
      const resume = context.pauseTurnClock?.();
      try {
        let windows: CdpTarget[] = [];
        while (Date.now() < deadline && !context.signal.aborted) {
          const info = registry.get(started.id, sessionId);
          if (!info || info.status !== 'running') {
            appsOf(registry).delete(started.id);
            const tail = registry.tail(started.id, sessionId, OUTPUT_TAIL_CHARS) ?? '';
            throw new Error(
              [`The app ${info ? describeStatus(info) : 'stopped'} before it opened a window.`, tail.trimEnd()]
                .filter(Boolean)
                .join('\n\n')
            );
          }
          if (await portAnswers(port, deps.fetch)) {
            windows = await listPages(port, deps.fetch, AbortSignal.timeout(LIST_TIMEOUT_MS)).catch(() => []);
            if (windows.length > 0) break;
          }
          await deps.sleep(POLL_MS);
        }
        if (windows.length === 0) {
          return capOutput(
            [
              `[${started.id}] started but no window answered within ${waitSeconds}s; it is still running.`,
              `Check its output with bash_output id="${started.id}", then try app_snapshot app="${started.id}".`,
            ].join('\n')
          );
        }
        return capOutput(
          [
            `Launched app "${started.id}". Its windows:`,
            ...windows.map(windowLine),
            '',
            `Drive it with app_snapshot app="${started.id}" first, then click and type by ref. Stop it with app_close.`,
          ].join('\n')
        );
      } finally {
        resume?.();
      }
    },
  };

  const appSnapshot: ToolDefinition = {
    schema: {
      name: 'app_snapshot',
      description:
        "List the launched app's windows and read one as a text outline with a [ref] on every control, the way browser_snapshot reads a page. Take one before clicking or typing, and again after the page changes.",
      parameters: {
        type: 'object',
        properties: {
          ...appProperty,
          ...windowProperty,
          max_chars: { type: 'number', description: `Default ${DEFAULT_SNAPSHOT_CHARS}, max ${MAX_SNAPSHOT_CHARS}.` },
        },
        required: ['app'],
        additionalProperties: false,
      },
    },
    approval: (input, context) => drivePrompt(requireApp(input, context), 'Read the windows', true),
    async run(input, context) {
      const app = requireApp(input, context);
      const maxChars = Math.min(optionalNumber(input, 'max_chars') ?? DEFAULT_SNAPSHOT_CHARS, MAX_SNAPSHOT_CHARS);
      return withPage(app, optionalString(input, 'window'), true, async (session, target, all) => {
        const snapshot = z
          .object({ url: z.string(), title: z.string(), text: z.string(), truncated: z.boolean() })
          .parse(await session.evaluate<unknown>(pageCall(SNAPSHOT_PAGE, maxChars, false)));
        context.report?.label(`Read ${snapshot.title || 'the app window'}`);
        return capOutput(
          [
            'Windows:',
            ...all.map(windowLine),
            '',
            `Window ${target.id}: ${snapshot.title} (${snapshot.url})`,
            snapshot.text,
            ...(snapshot.truncated ? ['', '[outline cut off; raise max_chars or scroll]'] : []),
          ].join('\n')
        );
      });
    },
  };

  const appClick: ToolDefinition = {
    schema: {
      name: 'app_click',
      description:
        "Click a control in the launched app by its ref from app_snapshot. Clicking a control that answers the app's own permission prompt (Allow, Deny, ...) asks the user first, every time. Anything inside a surface the app marks as running commands unasked (a terminal, a server-command form) is refused.",
      parameters: {
        type: 'object',
        properties: {
          ...appProperty,
          ref: { type: 'string', description: 'The ref from app_snapshot.' },
          ...windowProperty,
        },
        required: ['app', 'ref'],
        additionalProperties: false,
      },
    },
    approval: (input, context) => promptForActivation(input, context, requireString(input, 'ref'), null),
    async run(input, context) {
      const app = requireApp(input, context);
      const ref = requireString(input, 'ref');
      return withPage(app, optionalString(input, 'window'), true, async (session, target) => {
        const found = await inspect(session, ref);
        if (!found.exists) throw new Error(`No element with ref ${ref} in that window. Take a new app_snapshot.`);
        assertDrivable(found);
        assertActivationApproved(app, target, 'Click', answerOf(found, null), context);
        const outcome = await session.evaluate<ElementOutcome>(pageCall(CLICK_REF, ref));
        if (!outcome.ok) throw new Error(outcome.error);
        context.report?.label(`Clicked ${outcome.description}`);
        return `Clicked "${outcome.description}". Take a new app_snapshot to see what changed.`;
      });
    },
  };

  const appType: ToolDefinition = {
    schema: {
      name: 'app_type',
      description:
        "Type text into a field of the launched app by its ref, replacing what is there; `submit` then presses Enter. Password, PIN and one-time-code fields are refused: ask the user to fill those. Submitting a form whose button answers the app's permission prompt asks the user first. Anything inside a surface the app marks as running commands unasked (a terminal, a server-command form) is refused.",
      parameters: {
        type: 'object',
        properties: {
          ...appProperty,
          ref: { type: 'string', description: 'The ref from app_snapshot.' },
          text: { type: 'string', description: 'The text to put in the field.' },
          submit: { type: 'boolean', description: 'Press Enter after typing. Default false.' },
          ...windowProperty,
        },
        required: ['app', 'ref', 'text'],
        additionalProperties: false,
      },
    },
    async approval(input, context) {
      const app = requireApp(input, context);
      const ref = requireString(input, 'ref');
      return withPage(app, optionalString(input, 'window'), true, async (session, target) => {
        const found = await inspect(session, ref);
        if (!found.exists) throw new Error(`No element with ref ${ref} in that window. Take a new app_snapshot.`);
        assertDrivable(found);
        if (found.secret) throw new Error(SECRET_REFUSAL);
        // Typing alone answers nothing; `submit` presses Enter in the field, as app_press would.
        const answer = input.submit === true ? answerOf(found, 'Enter') : null;
        if (answer) return approvalPrompt(app, target, 'Type and submit with', answer);
        return drivePrompt(app, 'Type');
      });
    },
    async run(input, context) {
      const app = requireApp(input, context);
      const ref = requireString(input, 'ref');
      const text = typeof input.text === 'string' ? input.text : '';
      return withPage(app, optionalString(input, 'window'), true, async (session, target) => {
        const found = await inspect(session, ref);
        if (!found.exists) throw new Error(`No element with ref ${ref} in that window. Take a new app_snapshot.`);
        assertDrivable(found);
        if (found.secret) throw new Error(SECRET_REFUSAL);
        if (input.submit === true)
          assertActivationApproved(app, target, 'Type and submit with', answerOf(found, 'Enter'), context);
        const outcome = await session.evaluate<ElementOutcome>(pageCall(FILL_REF, ref, text));
        if (!outcome.ok) throw new Error(outcome.error);
        if (input.submit === true) {
          // Filling can change the form or move focus. Recheck before sending Enter.
          const focused = await inspect(session, null);
          assertDrivable(focused);
          if (!focused.exists || focused.ref !== ref) {
            throw new Error('The app moved focus while typing. Take a new app_snapshot before submitting.');
          }
          if (focused.secret) throw new Error(SECRET_REFUSAL);
          assertActivationApproved(app, target, 'Type and submit with', answerOf(focused, 'Enter'), context);
          await pressKey(session, 'Enter');
        }
        context.report?.label(`Typed into ${found.label || 'a field'}`);
        return `${outcome.description}${input.submit === true ? ' and pressed Enter' : ''}.`;
      });
    },
  };

  const appPress: ToolDefinition = {
    schema: {
      name: 'app_press',
      description: `Press one key in the launched app's focused element: ${Object.keys(KEYS).join(', ')}, or a single character. A key other than Tab, the arrows, PageUp/PageDown and Home/End on a control that answers the app's permission prompt asks the user first; typing into a password or one-time-code field is refused. Anything inside a surface the app marks as running commands unasked (a terminal, a server-command form) is refused.`,
      parameters: {
        type: 'object',
        properties: { ...appProperty, key: { type: 'string', description: 'The key.' }, ...windowProperty },
        required: ['app', 'key'],
        additionalProperties: false,
      },
    },
    approval(input, context) {
      const key = requireKey(input);
      if (!NAVIGATION_KEYS.has(key)) return promptForActivation(input, context, null, key);
      const app = requireApp(input, context);
      return withPage(app, optionalString(input, 'window'), true, async session => {
        assertDrivable(await inspect(session, null));
        return drivePrompt(app, `Press ${key}`);
      });
    },
    async run(input, context) {
      const app = requireApp(input, context);
      const key = requireKey(input);
      return withPage(app, optionalString(input, 'window'), true, async (session, target) => {
        const focused = await inspect(session, null);
        assertDrivable(focused);
        if (!NAVIGATION_KEYS.has(key)) {
          if (focused.exists && focused.secret && typesText(key)) throw new Error(SECRET_REFUSAL);
          assertActivationApproved(app, target, `Press ${key} on`, answerOf(focused, key), context);
        }
        await pressKey(session, key);
        context.report?.label(`Pressed ${key}`);
        return `Pressed ${key}.`;
      });
    },
  };

  const appScroll: ToolDefinition = {
    schema: {
      name: 'app_scroll',
      description: 'Scroll the launched app: an element into view by ref, or the view up, down, to the top or bottom.',
      parameters: {
        type: 'object',
        properties: {
          ...appProperty,
          ref: { type: 'string', description: 'Bring this element into view.' },
          direction: { type: 'string', enum: ['up', 'down', 'top', 'bottom'] },
          ...windowProperty,
        },
        required: ['app'],
        additionalProperties: false,
      },
    },
    approval: (input, context) => drivePrompt(requireApp(input, context), 'Scroll', true),
    async run(input, context) {
      const app = requireApp(input, context);
      const ref = optionalString(input, 'ref');
      const direction = optionalString(input, 'direction');
      const target: ScrollTarget | null = ref
        ? { ref }
        : direction === 'up' || direction === 'down' || direction === 'top' || direction === 'bottom'
          ? { direction }
          : null;
      if (!target) throw new Error('Pass a ref or a direction (up, down, top, bottom).');
      return withPage(app, optionalString(input, 'window'), true, async session => {
        const outcome = await session.evaluate<ElementOutcome>(pageCall(SCROLL_PAGE, target));
        if (!outcome.ok) throw new Error(outcome.error);
        return outcome.description;
      });
    },
  };

  const appScreenshot: ToolDefinition = {
    schema: {
      name: 'app_screenshot',
      description:
        "Capture one of the launched app's windows as an image you and the user see. Works with the window behind others and needs no screen permission. Any of its windows can be captured, including ones that cannot be driven.",
      parameters: {
        type: 'object',
        properties: {
          ...appProperty,
          ...windowProperty,
          caption: { type: 'string', description: 'What this capture shows, for the user.' },
        },
        required: ['app'],
        additionalProperties: false,
      },
    },
    approval: (input, context) => drivePrompt(requireApp(input, context), 'Capture a window', true),
    async run(input, context) {
      const app = requireApp(input, context);
      return withPage(app, optionalString(input, 'window'), false, async (session, target) => {
        const shot = z
          .object({ data: z.string() })
          .parse(await session.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false }));
        const bytes = Buffer.from(shot.data, 'base64');
        const caption = optionalString(input, 'caption') ?? (target.title || 'App window');
        const kept = await context.screen?.keepScreenshot(bytes, caption);
        if (kept) context.report?.media(kept);
        context.report?.label(`Captured ${target.title || 'the app window'}`);
        const shown = showImage(context, bytes, 'image/png');
        if (!shown.ok) return `Captured "${target.title}" and showed it to the user, but not to you: ${shown.reason}.`;
        return `Captured "${target.title}"${shown.pixels ? ` (${shown.pixels})` : ''}. You see it below this result in this reply only.`;
      });
    },
  };

  const appClose: ToolDefinition = {
    schema: {
      name: 'app_close',
      description: 'Stop an app started with app_launch, and its child processes.',
      parameters: { type: 'object', properties: appProperty, required: ['app'], additionalProperties: false },
    },
    async run(input, context) {
      const registry = requireRegistry(context);
      const sessionId = requireSessionId(context);
      const id = requireString(input, 'app');
      const apps = appsOf(registry);
      const app = apps.get(id);
      if (!app || app.sessionId !== sessionId) throw new Error(`No app "${id}" was launched in this conversation.`);
      apps.delete(id);
      const info = await registry.kill(id, sessionId);
      context.report?.label('Closed the app');
      return info ? `Stopped app "${id}" (${describeStatus(info)}).` : `App "${id}" had already stopped.`;
    },
  };

  return [appLaunch, appSnapshot, appClick, appType, appPress, appScroll, appScreenshot, appClose];
}

const SECRET_REFUSAL =
  'That is a password, PIN or one-time-code field. The agent never types those: ask the user to fill it in the app themselves.';

/** Refuses a click or key inside a surface that runs commands as the user with no card to answer. */
function assertDrivable(found: RefInspection): void {
  if (!found.exists || !found.noDrive) return;
  throw new Error(
    `That is inside ${found.noDrive}, which runs commands as the user without asking. The agent never clicks or types there: ask the user to do it in the app themselves.`
  );
}

const UNAPPROVED_ANSWER =
  'The user did not approve this app action. Call the tool again to ask about the current control.';

type Answer = ApprovalAnswer & { ref: string; label: string };

/**
 * The approval an action on `found` would answer. Enter in a form field answers through the
 * submit button, so the card and the binding use that button's label.
 */
function answerOf(found: RefInspection, key: string | null): Answer | null {
  if (!found.exists) return null;
  const target = found.ref ?? 'focus';
  if (key === 'Enter' && found.submitApproval) return { ...found.submitApproval, ref: `${target}:submit` };
  return found.approval ? { ...found.approval, ref: target, label: found.label } : null;
}

/** One launch's approval: the script it runs is part of it, so a script edited after the card is caught. */
function launchKey(cwd: string, command: string, script: string | undefined): string {
  return `${APP_LAUNCH_TOOL_NAME}\x00${cwd}\x00${command}\x00${script ?? ''}`;
}

/** Whether a key changes the focused field's text, which a secret field never gets from the agent. */
function typesText(key: string): boolean {
  return EDITING_KEYS.has(key) || !(key in KEYS);
}

/** The key by its KEYS name; a typed space or line break is the Space or Enter key, so the checks see it as one. */
function requireKey(input: Record<string, unknown>): string {
  const raw = requireString(input, 'key');
  const key = raw === ' ' ? 'Space' : raw === '\r' || raw === '\n' ? 'Enter' : raw;
  if (key in KEYS || [...key].length === 1) return key;
  throw new Error(
    `Unsupported key "${key}". Use one of ${Object.keys(KEYS).join(', ')}, or one character. Shortcuts with modifiers are not sent.`
  );
}

async function pressKey(session: CdpSession, key: string): Promise<void> {
  const known = KEYS[key];
  const base = known
    ? { key: key === 'Space' ? ' ' : key, code: known.code, windowsVirtualKeyCode: known.keyCode }
    : { key };
  // Only keyDown carries text: that is what makes the page see a character typed.
  const text = known ? known.text : key;
  await session.send('Input.dispatchKeyEvent', { type: 'keyDown', ...base, ...(text ? { text } : {}) });
  await session.send('Input.dispatchKeyEvent', { type: 'keyUp', ...base });
}

export const APP_TOOLS: readonly ToolDefinition[] = createAppTools();
