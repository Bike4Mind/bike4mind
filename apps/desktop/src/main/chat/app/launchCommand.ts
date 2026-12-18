/**
 * How app_launch turns the model's command into one that opens a debugging port the tool chose.
 * The port is never the model's to pick: a model that could name one could point the app_* tools
 * at any Chromium process listening on this machine.
 */

export type PackageScripts = Readonly<Record<string, string>>;

/** Shell syntax that would run more than one program, so an appended flag could land on the wrong one. */
const COMPOUND = /[;&|`<>\n]|\$\(/;
const ENV_ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=\S*$/;
const RUNNER = /^(pnpm|npm|yarn|bun)$/;
const DEBUG_FLAG = /remote-?debugging-?port|remoteDebuggingPort|inspect-brk|--inspect\b/i;

type Launcher = 'electron' | 'electron-vite';

/** The flag each launcher reads; electron-vite forwards its own spelling to Electron. */
function flagFor(launcher: Launcher, port: number): string {
  return launcher === 'electron-vite' ? `--remoteDebuggingPort ${port}` : `--remote-debugging-port=${port}`;
}

const PACKAGE_EXEC = /^(npx|bunx)$/;
/** The only flags allowed before the launcher: ones that take no value, so none can pick another package. */
const BARE_FLAG = /^(-y|--yes)$/;
/** A bare launcher name, or the one a project installed: not any file that happens to be called electron. */
const LAUNCHER_PATH = /^(?:(?:\.\/)?(?:.*\/)?node_modules\/\.bin\/)?(electron|electron-vite)$/;

/**
 * The launcher a command runs as its program: the first word after any env assignments, or the
 * one `npx`/`bunx`/`<runner> exec` runs. A launcher named anywhere else (`node tool.js electron`)
 * is an argument, not the program, and does not count.
 */
function launcherOf(words: readonly string[]): Launcher | null {
  const program = words.findIndex(word => !ENV_ASSIGNMENT.test(word));
  if (program < 0) return null;
  let index = program;
  if (PACKAGE_EXEC.test(words[index])) index += 1;
  else if (RUNNER.test(words[index]) && words[index + 1] === 'exec') index += 2;
  while (index < words.length && BARE_FLAG.test(words[index])) index += 1;
  const match = LAUNCHER_PATH.exec(words[index] ?? '');
  return match ? (match[1] as Launcher) : null;
}

/** Why a command cannot take the appended flag safely, or null when it can. */
function unsafeReason(text: string, what: string): string | null {
  if (COMPOUND.test(text)) {
    return `${what} must be one program, with no ;, &&, |, redirects or substitutions. Start the app on its own and do any setup with bash_execute first.`;
  }
  if (DEBUG_FLAG.test(text))
    return `${what} must leave out any debugging port or inspector flag; app_launch adds its own.`;
  return null;
}

/** `script` is the package.json script the command runs, when it runs one, for the approval card. */
export type LaunchPlan = { ok: true; command: string; script?: string } | { ok: false; reason: string };

/**
 * The command with the debugging flag appended where its launcher reads it, or why it cannot be.
 * `scripts` is the package.json `scripts` of the folder it runs in, for `pnpm dev` and the like.
 * A script gets the same checks as a typed command: it runs outside the sandbox, and the agent may
 * have just written it.
 */
export function planLaunch(command: string, port: number, scripts: PackageScripts | null): LaunchPlan {
  const trimmed = command.trim();
  if (!trimmed) return { ok: false, reason: 'The command is empty.' };
  const typedUnsafe = unsafeReason(trimmed, 'The command');
  if (typedUnsafe) return { ok: false, reason: typedUnsafe };

  const words = trimmed.split(/\s+/);
  const direct = launcherOf(words);
  if (direct) return { ok: true, command: `${trimmed} ${flagFor(direct, port)}` };

  // `pnpm dev`, `npm run dev`, `yarn start`: the script's own text says which launcher it runs.
  const program = words.findIndex(word => !ENV_ASSIGNMENT.test(word));
  const rest = program < 0 ? [] : words.slice(program);
  if (rest.length >= 2 && RUNNER.test(rest[0])) {
    const named = rest[1] === 'run' ? 2 : 1;
    const scriptName = rest[named];
    const script = scriptName ? scripts?.[scriptName]?.trim() : undefined;
    if (script && scriptName) {
      // Anything after the name (`--prefix ../other`, `-w pkg`) can run a script other than the one shown.
      if (rest.length > named + 1) {
        return {
          ok: false,
          reason: `Run the script by name alone (\`${rest.slice(0, named + 1).join(' ')}\`): nothing after it, so what runs is the script the user is shown.`,
        };
      }
      // Runners call these around the script, outside what the card shows.
      const hooks = [`pre${scriptName}`, `post${scriptName}`].filter(name => scripts?.[name] !== undefined);
      if (hooks.length > 0) {
        return {
          ok: false,
          reason: `The "${scriptName}" script has ${hooks.join(' and ')} scripts that would run with it. Run electron or electron-vite directly instead (\`pnpm exec electron-vite dev\`).`,
        };
      }
      const scriptUnsafe = unsafeReason(script, `The "${scriptName}" script`);
      if (scriptUnsafe) return { ok: false, reason: scriptUnsafe };
      const launcher = launcherOf(script.split(/\s+/));
      if (launcher) {
        // npm needs `--` to pass an argument through; pnpm and yarn pass it on as is and would hand a
        // literal `--` to the script, which electron-vite then reads as the end of its own options.
        const separator = rest[0] === 'npm' ? ' --' : '';
        return { ok: true, command: `${trimmed}${separator} ${flagFor(launcher, port)}`, script };
      }
    }
  }

  return {
    ok: false,
    reason:
      'app_launch starts Electron apps: the command, or the package.json script in `cwd` it runs, must start with electron or electron-vite (for example `pnpm exec electron-vite dev`, `pnpm dev`, `npx electron .`).',
  };
}

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/**
 * Whether the app_* tools may click and type in a page at this URL: the app's own UI, which is a
 * file it ships or its dev server on this machine. Anything else - a hosted sign-in page the app
 * opened, a site in an embedded view - can be screenshotted but not driven.
 */
export function isDrivableUrl(url: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.protocol === 'file:') return true;
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
  return LOOPBACK_HOSTS.has(parsed.hostname);
}
