import { readFileSync, renameSync, writeFileSync } from 'node:fs';

/**
 * The project folder linked to a production, keyed by production id. Desktop-local: the shared composition
 * schema does not carry it. Held in memory after the first read; every change rewrites the small JSON file.
 */
let storePath: string | null = null;
let cache: Map<string, string> | null = null;

/** Points the store at its file (or at nothing, which keeps it in memory only). */
export function configureLinkedFolderStore(path: string | null): void {
  storePath = path;
  cache = null;
}

function load(): Map<string, string> {
  if (cache) return cache;
  const loaded = new Map<string, string>();
  if (storePath) {
    try {
      const raw: unknown = JSON.parse(readFileSync(storePath, 'utf8'));
      if (raw && typeof raw === 'object') {
        for (const [id, folder] of Object.entries(raw)) if (typeof folder === 'string') loaded.set(id, folder);
      }
    } catch {
      // A missing or unreadable file starts empty.
    }
  }
  cache = loaded;
  return loaded;
}

export function getLinkedFolder(productionId: string): string | null {
  return load().get(productionId) ?? null;
}

export function setLinkedFolder(productionId: string, folder: string | null): void {
  const map = load();
  if (folder === null) {
    if (!map.delete(productionId)) return;
  } else {
    if (map.get(productionId) === folder) return;
    map.set(productionId, folder);
  }
  if (!storePath) return;
  const temporary = `${storePath}.tmp`;
  writeFileSync(temporary, JSON.stringify(Object.fromEntries(map)), { mode: 0o600 });
  renameSync(temporary, storePath);
}
