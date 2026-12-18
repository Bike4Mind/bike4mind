// Hues a person can be given in a shared notebook. Blue is left out: it is the app's own accent,
// which stands for "you".
const HUES = [35, 160, 300, 85, 200, 345, 125] as const;

/**
 * The colour that stands for one person wherever a shared notebook shows several: stable for a
 * user id, and one lightness and chroma across hues so no person reads louder than another.
 */
export function collaboratorColor(userId: string, mode: 'light' | 'dark'): string {
  let hash = 0;
  for (let i = 0; i < userId.length; i++) hash = (hash * 31 + userId.charCodeAt(i)) >>> 0;
  return `oklch(${mode === 'dark' ? 0.74 : 0.6} 0.14 ${HUES[hash % HUES.length]})`;
}
