import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { isLocalUrl } from '@shared/browserUrl';
import type { BrowserPage } from '../tools/types';

export type CaptureAspect = '9:16' | '16:9' | '1:1' | '4:5';

const CAPTURE_SIZES: Record<CaptureAspect, { width: number; height: number; suffix: string }> = {
  '9:16': { width: 1080, height: 1920, suffix: '9x16' },
  '16:9': { width: 1920, height: 1080, suffix: '16x9' },
  '1:1': { width: 1440, height: 1440, suffix: '1x1' },
  '4:5': { width: 1440, height: 1800, suffix: '4x5' },
};
const SCREEN_NAME = /^[a-z0-9-]{1,40}$/;
/** How long the page gets to reflow and finish any loads the resize set off, in ms. */
const SETTLE_MS = 5000;

export interface CaptureScreensInput {
  runFolder: string;
  name: string;
  sizes?: CaptureAspect[];
}

export interface CapturedScreen {
  aspect: CaptureAspect;
  path: string;
  width: number;
  height: number;
}

function assertLocalPage(page: BrowserPage): void {
  const url = page.currentUrl();
  if (isLocalUrl(url)) return;
  throw new Error(`Refused: captures are taken of local pages only, not ${url || 'a blank page'}.`);
}

/**
 * Screenshots the current local page at each deliverable size into `<runFolder>/screens/<name>-<WxH>.png`.
 * The page is always returned to its default viewport, even when a capture fails.
 */
export async function captureScreens(
  page: BrowserPage,
  input: CaptureScreensInput
): Promise<{ files: CapturedScreen[] }> {
  if (!SCREEN_NAME.test(input.name)) {
    throw new Error('Refused: a screen name is 1-40 lowercase letters, digits or dashes.');
  }
  const sizes = input.sizes ?? ['9:16', '16:9'];
  if (sizes.length === 0) throw new Error('Refused: no capture size was asked for.');
  assertLocalPage(page);

  const folder = join(input.runFolder, 'screens');
  await mkdir(folder, { recursive: true });

  const files: CapturedScreen[] = [];
  try {
    for (const aspect of sizes) {
      const { width, height, suffix } = CAPTURE_SIZES[aspect];
      await page.setViewport({ width, height });
      await page.settle(SETTLE_MS);
      // The page may have navigated while it settled; never capture somewhere that is not local.
      assertLocalPage(page);
      const path = join(folder, `${input.name}-${suffix}.png`);
      await writeFile(path, await page.screenshot());
      files.push({ aspect, path, width, height });
    }
  } finally {
    await page.setViewport(null);
  }
  return { files };
}
