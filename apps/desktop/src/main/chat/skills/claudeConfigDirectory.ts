import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';

/**
 * Claude Code's user config folder, whose `skills/` and `commands/` are the user's global skills:
 * `CLAUDE_CONFIG_DIR` when it names an absolute folder, as Claude Code itself reads it, else
 * `~/.claude`. A relative value is ignored: a packaged app's working directory is arbitrary.
 */
export function claudeConfigDirectory(env: NodeJS.ProcessEnv = process.env, home: string = homedir()): string {
  const configured = env.CLAUDE_CONFIG_DIR?.trim();
  return configured && isAbsolute(configured) ? resolve(configured) : join(home, '.claude');
}
