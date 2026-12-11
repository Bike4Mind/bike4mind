import { z } from 'zod';

export const PRODUCT_BRAND_FILE_PATH = '.bike4mind/marketing/brand.md';

export const PRODUCT_MARKETING_ANGLES = ['launch_clip', 'did_you_know', 'before_after', 'weekly_roundup'] as const;
export type ProductMarketingAngle = (typeof PRODUCT_MARKETING_ANGLES)[number];

/** How a draft is posted: a narrated video, one framed screenshot, or 2 to 4 ordered frames. */
export const PRODUCT_MARKETING_FORMATS = ['video', 'image', 'carousel'] as const;
export type ProductMarketingFormat = (typeof PRODUCT_MARKETING_FORMATS)[number];

export const PRODUCT_MARKETING_DEFAULT_MAX_DRAFTS_PER_DAY = 2;

const HEX_COLOR = /^#[0-9a-fA-F]{6}$/;
const ENV_VAR_NAME = /^[A-Z_][A-Z0-9_]*$/;
const LOCAL_HOSTNAMES = new Set(['localhost', '127.0.0.1', '[::1]']);

// Commands run unattended, so they must be one line: no chained or injected extra lines.
const commandSchema = z
  .string()
  .min(1)
  .max(500)
  .refine(value => !/[\r\n]/.test(value), 'Commands must be a single line');

// Same-origin absolute path: one leading "/", not "//", and no backslash, whitespace, control character or DEL.
// URL parsers treat "\\" as "/" and silently strip tab/CR/LF, so "/<tab>/host" would otherwise resolve to another host.
const hasControlOrSpace = (value: string): boolean =>
  [...value].some(char => char.charCodeAt(0) <= 0x20 || char.charCodeAt(0) === 0x7f);

const sameOriginPathSchema = z
  .string()
  .max(300)
  .regex(/^\/(?![/\\])[^\\]*$/, 'Must be an absolute path on the same origin, e.g. /login')
  .refine(value => !hasControlOrSpace(value), 'Must not contain spaces or control characters');

const fontFamilySchema = z.string().min(1).max(100);

// Repo-relative only: it is resolved against the product repo root.
const repoRelativePathSchema = z
  .string()
  .min(1)
  .max(300)
  .refine(
    value => !value.startsWith('/') && !/^[a-zA-Z]:[\\/]/.test(value) && !value.split(/[\\/]/).includes('..'),
    'Must be a path inside the repo (relative, no "..")'
  );

// A track the user owns, beside the brand file: resolved against its folder and never allowed to climb out of it.
const brandFolderAudioPathSchema = z
  .string()
  .min(1)
  .max(300)
  .refine(
    value => !value.startsWith('/') && !/^[a-zA-Z]:[\\/]/.test(value) && !value.split(/[\\/]/).includes('..'),
    'Must be a path inside the brand file folder (relative, no "..")'
  )
  .refine(value => /\.(mp3|wav|m4a|aac|ogg|flac)$/i.test(value), 'Must be an mp3, wav, m4a, aac, ogg or flac file');

/**
 * The bed under every cut. `file` is a track the user owns; `generate` makes one through the B4M music API on the
 * first run that needs it and reuses it after that. Absent means no music.
 */
const musicSchema = z.union([
  z.strictObject({ file: brandFolderAudioPathSchema }),
  z.strictObject({ generate: z.literal(true), prompt: z.string().trim().min(1).max(500).optional() }),
]);

// Strict subset of isLocalUrl in apps/desktop/src/shared/browserUrl.ts (common cannot import Desktop); keep in sync.
const isLocalBrandUrl = (value: string): boolean => {
  try {
    const { hostname } = new URL(value);
    return LOCAL_HOSTNAMES.has(hostname) || hostname.endsWith('.localhost');
  } catch {
    return false;
  }
};

const localUrlSchema = z
  .url()
  .refine(isLocalBrandUrl, 'run.url must be a local URL (localhost, 127.0.0.1, [::1] or *.localhost)');

export const PRODUCT_LOGIN_CODE_LENGTH_MIN = 4;
export const PRODUCT_LOGIN_CODE_LENGTH_MAX = 8;

const envVarNameSchema = z.string().regex(ENV_VAR_NAME, 'Name an environment variable, not a literal value');

/**
 * Stricter than isLocalBrandUrl (no *.localhost): an http(s) url on a loopback host only, since sign-in codes are read
 * from it. Desktop applies the same check before every mailbox request.
 */
export const isLocalMailboxUrl = (value: string): boolean => {
  try {
    const { protocol, hostname } = new URL(value);
    return (protocol === 'http:' || protocol === 'https:') && LOCAL_HOSTNAMES.has(hostname);
  } catch {
    return false;
  }
};

// Only a local mail catcher: the sign-in code is read from the developer's own machine, never a hosted inbox.
const mailboxSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('mailpit'),
    url: z
      .url({ protocol: /^https?$/ })
      .refine(isLocalMailboxUrl, 'mailbox.url must be on localhost, 127.0.0.1 or [::1]'),
  }),
]);

const loginSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('none') }),
  z.strictObject({
    kind: z.literal('form'),
    path: sameOriginPathSchema,
    userEnv: envVarNameSchema,
    passwordEnv: envVarNameSchema,
  }),
  z.strictObject({
    kind: z.literal('email-code'),
    path: sameOriginPathSchema,
    emailEnv: envVarNameSchema,
    codeLength: z.number().int().min(PRODUCT_LOGIN_CODE_LENGTH_MIN).max(PRODUCT_LOGIN_CODE_LENGTH_MAX).default(6),
    // Generous by default: a cold dev server compiles the login page and the send route on first hit.
    codeWaitSec: z.number().int().min(10).max(600).default(120),
    mailbox: mailboxSchema,
  }),
]);

export const ProductBrandFrontmatterSchema = z.strictObject({
  name: z.string().min(1).max(80),
  tagline: z.string().max(200),
  url: z.url(),
  audience: z.string().max(500),
  tone: z.string().max(500),
  voice: z.strictObject({
    voiceId: z.string().min(1).max(100),
    model: z.string().optional(),
    stability: z.number().min(0).max(1).optional(),
    similarityBoost: z.number().min(0).max(1).optional(),
  }),
  colors: z
    .record(z.string(), z.string().regex(HEX_COLOR, 'Colors are #RRGGBB'))
    .refine(colors => Object.keys(colors).length <= 12, 'At most 12 colors'),
  typography: z.strictObject({
    headline: fontFamilySchema.optional(),
    body: fontFamilySchema.optional(),
    mono: fontFamilySchema.optional(),
  }),
  logo: repoRelativePathSchema,
  features: z
    .array(
      z.strictObject({
        name: z.string().min(1).max(100),
        oneLiner: z.string().min(1).max(300),
        path: repoRelativePathSchema.optional(),
      })
    )
    .max(50)
    .default([]),
  neverSay: z.array(z.string().min(1).max(200)).max(50).default([]),
  run: z.strictObject({
    install: commandSchema.optional(),
    start: commandSchema,
    url: localUrlSchema,
    readyPath: sameOriginPathSchema.optional(),
    timeoutSec: z.number().int().min(5).max(600).default(120),
  }),
  login: loginSchema,
  seed: z.strictObject({ command: commandSchema }),
  cadence: z.strictObject({ maxDraftsPerDay: z.number().int().min(0).max(10) }).optional(),
  music: musicSchema.optional(),
});

export type ProductBrandFrontmatter = z.infer<typeof ProductBrandFrontmatterSchema>;
export type ProductBrandMusic = z.infer<typeof musicSchema>;
export type ProductLoginMailbox = z.infer<typeof mailboxSchema>;
