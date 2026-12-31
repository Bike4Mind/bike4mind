import { luminance, sceneColors } from '../localGeneration/sceneStyle';

export const num = (value: number): number => Number(value.toFixed(2));
export const px = (value: number): string => `${num(value)}px`;
export const boxCss = ({ x, y, w, h }: { x: number; y: number; w: number; h: number }): string =>
  `left: ${px(x)}; top: ${px(y)}; width: ${px(w)}; height: ${px(h)};`;

export const contrastRatio = (a: string, b: string): number => {
  const [high, low] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (high + 0.05) / (low + 0.05);
};

const chroma = (hex: string): number => {
  const channels = [1, 3, 5].map(at => parseInt(hex.slice(at, at + 2), 16));
  return Math.max(...channels) - Math.min(...channels);
};

/** The product's main colour; undefined when all of them are close to grey. */
export const mainColor = (colors: readonly string[]): string | undefined =>
  sceneColors(colors).find(color => chroma(color) > 60);
