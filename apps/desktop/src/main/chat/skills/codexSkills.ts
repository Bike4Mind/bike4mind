import { readdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';

/**
 * The Codex engine's home folder: `CODEX_HOME` when it names an absolute folder, as the Codex CLI
 * reads it, else `~/.codex`. A relative value is ignored, as in claudeConfigDirectory.
 */
export function codexHomeDirectory(env: NodeJS.ProcessEnv = process.env, home: string = homedir()): string {
  const configured = env.CODEX_HOME?.trim();
  return configured && isAbsolute(configured) ? resolve(configured) : join(home, '.codex');
}

/** How deep under `<codex home>/skills` a SKILL.md is looked for: `review-pr/` and `.system/review-pr/`. */
const MAX_DEPTH = 2;

/**
 * Each folder holding a SKILL.md under `<codexHome>/skills`, where a user's Codex skills live. Every
 * session may read them (SkillCatalog.readableDirectories), but they are not added to the catalog, so
 * no model is told about them: one is read only when a prompt or skill names its path. A missing folder
 * yields none.
 */
export async function codexSkillDirectories(codexHome: string): Promise<string[]> {
  const found: string[] = [];
  const visit = async (directory: string, depth: number): Promise<void> => {
    const entries = await readdir(directory, { withFileTypes: true }).catch(() => []);
    if (depth > 0 && entries.some(entry => entry.name === 'SKILL.md' && (entry.isFile() || entry.isSymbolicLink()))) {
      found.push(directory);
      return;
    }
    if (depth === MAX_DEPTH) return;
    // A linked skill is followed here; ChatService.skillFolders drops one whose real path is broad or protected.
    const children = entries.filter(entry => entry.isDirectory() || entry.isSymbolicLink());
    await Promise.all(children.map(child => visit(join(directory, child.name), depth + 1)));
  };
  await visit(join(codexHome, 'skills'), 0);
  return found.sort();
}
