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

/** The flag each launcher reads; electron-vite forwards its own spelling to Electron. */
function flagFor(launcher: 'electron' | 'electron-vite', port: number): string {
  return launcher === 'electron-vite' ? `--remoteDebuggingPort ${port}` : `--remote-debugging-port=${port}`;
}

function launcherIn(text: string): 'electron' | 'electron-vite' | null {
  if (/(^|[\s/])electron-vite(\s|$)/.test(text)) return 'electron-vite';
  if (/(^|[\s/])electron(\s|$)/.test(text)) return 'electron';
  return null;
}

export type LaunchPlan = { ok: true; command: string } | { ok: false; reason: string };

/**
 * The command with the debugging flag appended where its launcher reads it, or why it cannot be.
 * `scripts` is the package.json `scripts` of the folder it runs in, for `pnpm dev` and the like.
 */
export function planLaunch(command: string, port: number, scripts: PackageScripts | null): LaunchPlan {
  const trimmed = command.trim();
  if (!trimmed) return { ok: false, reason: 'The command is empty.' };
  if (COMPOUND.test(trimmed)) {
    return {
      ok: false,
      reason:
        'app_launch takes one program, with no ;, &&, |, redirects or substitutions. Start the app on its own and do any setup with bash_execute first.',
    };
  }
  if (DEBUG_FLAG.test(trimmed)) {
    return { ok: false, reason: 'Leave out any debugging port or inspector flag; app_launch adds its own.' };
  }

  const words = trimmed.split(/\s+/);
  const program = words.findIndex(word => !ENV_ASSIGNMENT.test(word));
  const rest = program < 0 ? [] : words.slice(program);

  const direct = launcherIn(rest.join(' '));
  if (direct) return { ok: true, command: `${trimmed} ${flagFor(direct, port)}` };

  // `pnpm dev`, `npm run dev`, `yarn start`: the script's own text says which launcher it runs.
  if (rest.length >= 2 && RUNNER.test(rest[0])) {
    const scriptName = rest[1] === 'run' ? rest[2] : rest[1];
    const script = scriptName ? scripts?.[scriptName] : undefined;
    const launcher = script ? launcherIn(script) : null;
    if (launcher) {
      // npm needs `--` to pass an argument through; pnpm and yarn pass it on as is and would hand a
      // literal `--` to the script, which electron-vite then reads as the end of its own options.
      const separator = rest[0] === 'npm' ? ' --' : '';
      return { ok: true, command: `${trimmed}${separator} ${flagFor(launcher, port)}` };
    }
  }

  return {
    ok: false,
    reason:
      'app_launch starts Electron apps: the command must run electron or electron-vite, directly or through a package.json script in `cwd` (for example `pnpm exec electron-vite dev`, `pnpm dev`, `npx electron .`).',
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
