const SANS = "-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif";
const SERIF = "Georgia, 'Iowan Old Style', 'Palatino Linotype', Palatino, 'Times New Roman', serif";

/** Solid colours only, one accent per theme; email clients drop gradients unevenly. */
export interface NewsletterTheme {
  name: string;
  scheme: 'light' | 'dark';
  logoKey: string;
  canvas: string;
  paper: string;
  paperBorder: string;
  ink: string;
  muted: string;
  rule: string;
  frame: string;
  panel: string;
  accent: string;
  onAccent: string;
  link: string;
  placeholderBg: string;
  placeholderLine: string;
  buttonRadius: number;
  cardRadius: number;
  fontBody: string;
  fontHead: string;
  fontLabel: string;
  fontLetter: string;
  wordmark: { font: string; weight: number; size: number; tracking: string; upper: boolean };
}

export const DEFAULT_NEWSLETTER_THEME = 'bike4mind';

export const NEWSLETTER_THEMES: Readonly<Record<string, NewsletterTheme>> = {
  bike4mind: {
    name: 'Bike4Mind',
    scheme: 'light',
    logoKey: 'bike4mind',
    canvas: '#eceef2',
    paper: '#ffffff',
    paperBorder: '#ffffff',
    ink: '#111418',
    muted: '#5a6370',
    rule: '#e1e4ea',
    frame: '#c4cad5',
    panel: '#f3f5f9',
    accent: '#1f5eff',
    onAccent: '#ffffff',
    link: '#1f5eff',
    placeholderBg: '#f5f7fa',
    placeholderLine: '#a9b3c2',
    buttonRadius: 8,
    cardRadius: 10,
    fontBody: SANS,
    fontHead: SANS,
    fontLabel: SANS,
    fontLetter: SERIF,
    wordmark: { font: SANS, weight: 800, size: 20, tracking: '-0.02em', upper: false },
  },
};

/** The named theme, or the default for an unknown or missing id. */
export function getNewsletterTheme(id?: string): NewsletterTheme {
  return (
    (id && Object.prototype.hasOwnProperty.call(NEWSLETTER_THEMES, id) && NEWSLETTER_THEMES[id]) ||
    NEWSLETTER_THEMES[DEFAULT_NEWSLETTER_THEME]
  );
}
