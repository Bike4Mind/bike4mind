import { copyFile, lstat, mkdir, readdir, realpath, rm } from 'node:fs/promises';
import { basename, join, sep } from 'node:path';
import { RUN_FOLDER_RETENTION_MS } from './caps';

/** What a redo may reuse from the earlier draft's run, as the run prompt lays the folder out. */
export const PREVIOUS_ASSET_FOLDERS = [
  'screens',
  'voice',
  'music',
  'composition-9x16',
  'composition-16x9',
  'image-1x1',
  'image-4x5',
  'carousel-4x5',
] as const;

/**
 * `<root>/<productId>/music`: the product's generated music bed (music.ts), kept across runs and never pruned.
 * Run ids are a timestamp and a hex suffix, so none is ever named this.
 */
export const PRODUCT_MUSIC_FOLDER = 'music';

const RUN_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

/** `<root>/<productId>/<runId>`, created, as its real path: the grant and the write carve-out compare real paths. */
export async function createRunFolder(root: string, productId: string, runId: string): Promise<string> {
  const folder = join(root, productId, runId);
  await mkdir(folder, { recursive: true, mode: 0o700 });
  return realpath(folder);
}

async function directoriesIn(folder: string): Promise<string[]> {
  const entries = await readdir(folder, { withFileTypes: true }).catch(() => []);
  // isDirectory on a Dirent is false for a link, so a link to elsewhere is never followed or deleted through.
  return entries.filter(entry => entry.isDirectory()).map(entry => join(folder, entry.name));
}

/**
 * Deletes run folders last changed more than RUN_FOLDER_RETENTION_MS before `now`, except `keep`
 * (the active run's) and each product's PRODUCT_MUSIC_FOLDER. Each failure is logged and skipped;
 * pruning never fails a run.
 */
export async function pruneRunFolders(
  root: string,
  now: Date,
  keep: readonly string[],
  warn: (message: string) => void
): Promise<number> {
  const cutoff = now.getTime() - RUN_FOLDER_RETENTION_MS;
  const kept = new Set(keep);
  let removed = 0;
  for (const productFolder of await directoriesIn(root)) {
    for (const runFolder of await directoriesIn(productFolder)) {
      if (basename(runFolder) === PRODUCT_MUSIC_FOLDER) continue;
      try {
        const real = await realpath(runFolder);
        if (kept.has(runFolder) || kept.has(real)) continue;
        if ((await lstat(runFolder)).mtime.getTime() >= cutoff) continue;
        await rm(runFolder, { recursive: true, force: true });
        removed += 1;
      } catch (error) {
        warn(`MARKETING: could not prune ${runFolder}: ${String(error)}`);
      }
    }
  }
  return removed;
}

/** Copies regular files and folders only; a link is skipped, so nothing outside `from` is ever read. */
async function copyTree(from: string, to: string): Promise<void> {
  await mkdir(to, { recursive: true });
  for (const entry of await readdir(from, { withFileTypes: true })) {
    const source = join(from, entry.name);
    const target = join(to, entry.name);
    if (entry.isDirectory()) await copyTree(source, target);
    else if (entry.isFile()) await copyFile(source, target);
  }
}

/**
 * Copies the earlier draft's screenshots, voice and composition sources from its own run folder
 * into `<runFolder>/previous/`, so the redo session reads them inside the only folder its grant
 * covers. False when that folder no longer exists (pruned, or made on another computer).
 */
export async function copyPreviousAssets(
  root: string,
  productId: string,
  earlierRunId: string,
  runFolder: string
): Promise<boolean> {
  if (!RUN_ID_PATTERN.test(earlierRunId)) return false;
  const productRoot = await realpath(join(root, productId)).catch(() => null);
  const earlier = await realpath(join(root, productId, earlierRunId)).catch(() => null);
  if (productRoot === null || earlier === null || !earlier.startsWith(productRoot + sep)) return false;
  if (!(await lstat(join(root, productId, earlierRunId))).isDirectory()) return false;

  const previous = join(runFolder, 'previous');
  await mkdir(previous, { recursive: true });
  for (const name of PREVIOUS_ASSET_FOLDERS) {
    const source = join(earlier, name);
    const stats = await lstat(source).catch(() => null);
    if (stats?.isDirectory()) await copyTree(source, join(previous, name));
  }
  return true;
}
