import { resolve } from 'node:path';

/**
 * The project folder the user linked to a production (production id to folder path). A minimal in-memory
 * stand-in: the folder picker's persistent store replaces this module, keeping these two signatures.
 */
const linked = new Map<string, string>();

export function getLinkedFolder(productionId: string): string | null {
  return linked.get(productionId) ?? null;
}

export function setLinkedFolder(productionId: string, folder: string | null): void {
  if (folder && folder.trim()) linked.set(productionId, resolve(folder));
  else linked.delete(productionId);
}
