import path from 'node:path';
import { buildSync } from 'esbuild';

/** Entry that installs the console redaction shim; resolved against the repo root. */
export const CONSOLE_REDACTION_ENTRY = 'packages/server-utils/src/bootstrap/lambdaConsoleRedaction.ts';

/**
 * The console redaction shim as a self-contained script for `nodejs.banner`. SST's Function
 * builder forwards only some esbuild options and silently drops `inject`, so the shim cannot be
 * bundled in as a module; a banner is emitted verbatim at the top of every bundle instead.
 * Needs `@bike4mind/observability` built (the core build every deploy already runs).
 */
export function consoleRedactionBanner(root: string): string {
  const result = buildSync({
    entryPoints: [path.join(root, CONSOLE_REDACTION_ENTRY)],
    absWorkingDir: root,
    bundle: true,
    write: false,
    format: 'iife',
    platform: 'node',
    target: 'node24',
    minify: true,
    legalComments: 'none',
    logLevel: 'silent',
  });
  return result.outputFiles[0].text.trim();
}

/**
 * `banner` with `mark` in front of it as a comment. A deploy that sets FUNCTION_BUNDLE_MARK gives
 * every function SST bundles from source new bytes, so each is uploaded again even when its code
 * is unchanged since the last deploy. Prebuilt bundles (the Next.js site in infra/web.ts) and
 * container image functions (infra/callableFunctionRuntime.ts) never get the banner, so no mark.
 * Set it as a variable on the deployer's GitHub Environment for one tier (a repo-level variable
 * reaches every tier). Change the value to force again; leave it set, since removing it changes
 * every bundle and uploads every function a second time.
 */
export function withBundleMark(banner: string, mark = process.env.FUNCTION_BUNDLE_MARK): string {
  const safe = (mark ?? '').replace(/[^A-Za-z0-9._-]/g, '');
  return safe ? `/* ${safe} */${banner}` : banner;
}
