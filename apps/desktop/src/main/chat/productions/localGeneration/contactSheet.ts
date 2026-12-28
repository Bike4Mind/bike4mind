import { extname } from 'node:path';
import type { AuthoredShot } from './authoredSceneRunner';
import { escapeHtml } from './sceneStyle';

export interface SheetItem {
  path: string;
  label: string;
}

/** px. The long edge a model reads an image at; a wider sheet would only be scaled down. */
const SHEET_WIDTH = 1536;
const LABEL_HEIGHT = 34;

/** One labelled grid of images as a still scene, so it is drawn by the same offline browser as the shots. */
export function contactSheet(items: readonly SheetItem[], columns: number, cellAspect = 1): AuthoredShot {
  const cell = Math.floor(SHEET_WIDTH / columns);
  const imageHeight = Math.round(cell / cellAspect);
  const assets = items.map((item, index) => ({
    name: `item-${index + 1}${extname(item.path).toLowerCase()}`,
    path: item.path,
  }));
  const cells = items.map(
    (item, index) =>
      `<div class="cell"><img src="assets/${assets[index]!.name}" alt=""><div class="label">${escapeHtml(item.label)}</div></div>`
  );
  return {
    scene: {
      html: `<div class="grid">${cells.join('')}</div>`,
      // Mid grey, so both light and dark art with a transparent background can be seen.
      css: `.grid { display: grid; grid-template-columns: repeat(${columns}, ${cell}px); background: #7d838c; }
.cell { width: ${cell}px; height: ${imageHeight + LABEL_HEIGHT}px; overflow: hidden; border: 1px solid #22262c; }
.cell img { display: block; width: 100%; height: ${imageHeight}px; object-fit: contain; }
.label { height: ${LABEL_HEIGHT}px; padding: 6px 8px; overflow: hidden; white-space: nowrap; background: #14171b; color: #ffffff; font: 16px/20px sans-serif; }`,
      script: '',
    },
    sharedCss: '',
    assets,
    size: { width: cell * columns, height: Math.ceil(items.length / columns) * (imageHeight + LABEL_HEIGHT) },
    durationSeconds: 1,
  };
}
