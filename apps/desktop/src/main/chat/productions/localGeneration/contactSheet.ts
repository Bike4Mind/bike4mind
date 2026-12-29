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
export function contactSheet(
  items: readonly SheetItem[],
  columns: number,
  options: {
    cellAspect?: number;
    width?: number;
    /** The bottom fraction of each picture to mark as covered by captions. */
    captions?: number;
  } = {}
): AuthoredShot {
  const { cellAspect = 1, width = SHEET_WIDTH, captions = 0 } = options;
  const cell = Math.floor(width / columns);
  const imageHeight = Math.round(cell / cellAspect);
  const assets = items.map((item, index) => ({
    name: `item-${index + 1}${extname(item.path).toLowerCase()}`,
    path: item.path,
  }));
  const covered = captions > 0 ? '<div class="covered">captions</div>' : '';
  const cells = items.map(
    (item, index) =>
      `<div class="cell"><div class="picture"><img src="assets/${assets[index]!.name}" alt="">${covered}</div><div class="label">${escapeHtml(item.label)}</div></div>`
  );
  return {
    scene: {
      html: `<div class="grid">${cells.join('')}</div>`,
      // Mid grey, so both light and dark art with a transparent background can be seen.
      css: `.grid { display: grid; grid-template-columns: repeat(${columns}, ${cell}px); background: #7d838c; }
.cell { width: ${cell}px; height: ${imageHeight + LABEL_HEIGHT}px; overflow: hidden; border: 1px solid #22262c; }
.picture { position: relative; }
.covered { position: absolute; left: 0; right: 0; bottom: 0; height: ${(captions * 100).toFixed(2)}%; border-top: 2px dashed #ff3b6b; background: rgba(255, 59, 107, 0.16); color: #ff3b6b; font: 14px/20px sans-serif; text-align: right; }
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
