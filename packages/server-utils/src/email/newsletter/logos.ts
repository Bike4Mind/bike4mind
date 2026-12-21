/**
 * Logo registry. Files live under the email-assets prefix at `newsletters/logos/<file>`: `<key>.png`
 * for light backgrounds, `<key>-dark.png` for dark ones, `<key>-mark.png` for the square mark used
 * in small slots. Upload a file before adding its key here; an unknown key renders as text.
 */

export const LOGO_KEY_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
export const NEWSLETTER_LOGO_PATH = 'newsletters/logos/';

/** A logo at least this many times as wide as it is tall carries its name; a squarer mark gets the name beside it. */
export const WORDMARK_RATIO = 1.5;

/** Logo heights in px per slot, measured on the visible artwork. */
export const LOGO_HEIGHT = {
  masthead: 30,
  sibling: 20,
  news: 20,
  newsWordmark: 16,
  pick: 20,
  poweredBy: 18,
  inline: 20,
} as const;

interface LogoFile {
  file: string;
  width: number;
  height: number;
  /** Height of the visible artwork when the file carries clear space around it. */
  inkHeight?: number;
}

export interface LogoEntry extends LogoFile {
  /** Display name, the alt text where a slot has none of its own. */
  name: string;
  darkFile?: string;
  mark?: LogoFile & { darkFile?: string };
}

export type LogoRegistry = Readonly<Record<string, LogoEntry>>;

export const LOGOS: LogoRegistry = {
  bike4mind: { file: 'bike4mind.png', width: 504, height: 120, name: 'Bike4Mind' },
};

export interface ResolvedLogo {
  src: string;
  width: number;
  height: number;
  inkHeight: number;
  name: string;
}

export interface ResolveLogoOptions {
  /** Public URL of the email-assets prefix, e.g. `https://cdn.example.com/email-assets/`. */
  assetUrlPrefix: string;
  dark?: boolean;
  mark?: boolean;
  registry?: LogoRegistry;
}

const logoUrl = (prefix: string, file: string) => `${prefix.replace(/\/+$/, '')}/${NEWSLETTER_LOGO_PATH}${file}`;

/** The absolute file for a slot and theme, or undefined for an unknown key (the renderer reports it). */
export function resolveLogo(key: string, options: ResolveLogoOptions): ResolvedLogo | undefined {
  const { assetUrlPrefix, dark = false, mark = false, registry = LOGOS } = options;
  if (!LOGO_KEY_PATTERN.test(key) || !Object.prototype.hasOwnProperty.call(registry, key)) return undefined;
  const entry = registry[key];
  const pick = mark && entry.mark ? entry.mark : entry;
  const file = dark && pick.darkFile ? pick.darkFile : pick.file;
  return {
    src: logoUrl(assetUrlPrefix, file),
    width: pick.width,
    height: pick.height,
    inkHeight: pick.inkHeight ?? pick.height,
    name: entry.name,
  };
}

/** Drawn size for a slot height, scaled so the visible artwork (not the clear space) is `height` tall. */
export function logoBox(logo: ResolvedLogo, height: number): { width: number; height: number } {
  const ink = logo.inkHeight > 0 && logo.inkHeight <= logo.height ? logo.inkHeight : logo.height;
  const drawn = Math.max(1, Math.round((height * logo.height) / ink));
  return { width: Math.max(1, Math.round((drawn * logo.width) / logo.height)), height: drawn };
}

export function carriesName(logo: ResolvedLogo): boolean {
  return logo.width / logo.height >= WORDMARK_RATIO;
}
