import { DEFAULT_TEXT_SIZE, TEXT_SIZES, type TextSize } from '@bike4mind/common';

/**
 * Device-local copy of the `textSize` user preference, read before the user loads so the page
 * paints at the right size. The account preference wins once it arrives (TextSizeSync).
 */
export const TEXT_SIZE_STORAGE_KEY = 'b4m-text-size';

/**
 * Scale the UI to `size` and remember it on this device. Sizes are rem (pxToRem converts the px
 * ones), and a percentage keeps the browser's own font-size setting as the base.
 */
export function applyTextSize(size: TextSize, root: HTMLElement = document.documentElement): void {
  root.style.fontSize = size === DEFAULT_TEXT_SIZE ? '' : `${size}%`;
  try {
    window.localStorage.setItem(TEXT_SIZE_STORAGE_KEY, String(size));
  } catch {
    // Not persisting the device cache only costs a resize on the next load; the account copy remains.
  }
}

/**
 * Inline pre-paint script for the root layout, mirroring ColorSchemeScript: applies the cached
 * size before React mounts so the page does not render at 100% and then jump.
 */
export function textSizeBootstrapScript(): string {
  const allowed = JSON.stringify(TEXT_SIZES);
  const key = JSON.stringify(TEXT_SIZE_STORAGE_KEY);
  return `(function(){try{var s=Number(localStorage.getItem(${key}));if(s!==${DEFAULT_TEXT_SIZE}&&${allowed}.indexOf(s)!==-1){document.documentElement.style.fontSize=s+'%';}}catch(e){}})();`;
}
