import { copyFile, mkdir, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import carousel4x5 from './starters/carousel-4x5.html?raw';
import starter16x9 from './starters/composition-16x9.html?raw';
import starter9x16 from './starters/composition-9x16.html?raw';
import image1x1 from './starters/image-1x1.html?raw';
import image4x5 from './starters/image-4x5.html?raw';

/**
 * The known-good compositions a run starts from, by run-folder composition directory: the two video cuts,
 * then the stills (an image post at 1:1 and 4:5, a carousel at 4:5; see stills.ts). Each passes
 * `hyperframes check` as shipped (starter.toolchain.repo.test.ts); keep it that way when editing them.
 */
export const STARTER_COMPOSITIONS: Readonly<
  Record<'composition-9x16' | 'composition-16x9' | 'image-1x1' | 'image-4x5' | 'carousel-4x5', string>
> = {
  'composition-9x16': starter9x16,
  'composition-16x9': starter16x9,
  'image-1x1': image1x1,
  'image-4x5': image4x5,
  'carousel-4x5': carousel4x5,
};

/**
 * Run-folder asset folders a composition may use. Hyperframes refuses an asset path that climbs
 * out of the composition folder ("../"), so each check and render copies these into it first.
 */
export const RUN_ASSET_FOLDERS = ['screens', 'voice', 'music'] as const;

/**
 * Writes each starter as `<runFolder>/<dir>/index.html`, leaving any composition already there
 * untouched. Returns the directories that got a starter.
 */
export async function seedStarterCompositions(runFolder: string): Promise<string[]> {
  const seeded: string[] = [];
  for (const [directory, html] of Object.entries(STARTER_COMPOSITIONS)) {
    const folder = join(runFolder, directory);
    await mkdir(folder, { recursive: true });
    try {
      await writeFile(join(folder, 'index.html'), html, { flag: 'wx' });
      seeded.push(directory);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
  }
  return seeded;
}

/** Copies the regular files directly in `from` into `to`; links and folders are skipped. */
async function copyFiles(from: string, to: string): Promise<void> {
  const entries = await readdir(from, { withFileTypes: true }).catch(() => []);
  const files = entries.filter(entry => entry.isFile());
  if (files.length === 0) return;
  await mkdir(to, { recursive: true });
  for (const file of files) await copyFile(join(from, file.name), join(to, file.name));
}

/**
 * Copies each RUN_ASSET_FOLDERS folder into the same-named folder inside `compositionDir`:
 * first a redo's `previous/<folder>`, then the run's own `<folder>`, so a file made this run wins.
 * Only regular files are copied, so nothing outside the run folder is read. `compositionDir` must
 * already be checked to be inside the run folder.
 */
export async function syncRunAssets(runFolder: string, compositionDir: string): Promise<void> {
  for (const name of RUN_ASSET_FOLDERS) {
    const target = join(compositionDir, name);
    await copyFiles(join(runFolder, 'previous', name), target);
    await copyFiles(join(runFolder, name), target);
  }
}
