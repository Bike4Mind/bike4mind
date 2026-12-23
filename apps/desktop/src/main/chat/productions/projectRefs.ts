import { readFileSync, renameSync, writeFileSync } from 'node:fs';

/**
 * The Files ids uploaded from a production's linked project folder: its page screenshots (best first) and its logo.
 * Desktop-local like linkedFolder.ts, so Direct's kit and the shots board read them without a rescan or a fetch.
 */
export interface ProjectRefs {
  screens: string[];
  logo: string | null;
}

const EMPTY: ProjectRefs = { screens: [], logo: null };

let storePath: string | null = null;
let cache: Map<string, ProjectRefs> | null = null;

export function configureProjectRefsStore(path: string | null): void {
  storePath = path;
  cache = null;
}

const isId = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{24}$/.test(value);

function load(): Map<string, ProjectRefs> {
  if (cache) return cache;
  const loaded = new Map<string, ProjectRefs>();
  if (storePath) {
    try {
      const raw: unknown = JSON.parse(readFileSync(storePath, 'utf8'));
      if (raw && typeof raw === 'object') {
        for (const [id, value] of Object.entries(raw as Record<string, unknown>)) {
          const entry = value as { screens?: unknown; logo?: unknown } | null;
          if (!entry || typeof entry !== 'object') continue;
          const screens = Array.isArray(entry.screens) ? entry.screens.filter(isId) : [];
          loaded.set(id, { screens, logo: isId(entry.logo) ? entry.logo : null });
        }
      }
    } catch {
      // A missing or unreadable file starts empty.
    }
  }
  cache = loaded;
  return loaded;
}

export function getProjectRefs(productionId: string): ProjectRefs {
  return load().get(productionId) ?? EMPTY;
}

export function setProjectRefs(productionId: string, refs: ProjectRefs): void {
  const map = load();
  if (!refs.screens.length && !refs.logo) map.delete(productionId);
  else map.set(productionId, { screens: [...refs.screens], logo: refs.logo });
  if (!storePath) return;
  const temporary = `${storePath}.tmp`;
  writeFileSync(temporary, JSON.stringify(Object.fromEntries(map)), { mode: 0o600 });
  renameSync(temporary, storePath);
}
