import {
  NEWSLETTER_BRIEF_FIELDS,
  NEWSLETTER_HERO_POSITIONS,
  type NewsletterIssue,
  type NewsletterProblem,
} from '@bike4mind/common';
import { escapeHtml } from '@bike4mind/utils/escapeHtml';
import { LOGO_HEIGHT, carriesName, logoBox, resolveLogo, type LogoRegistry, type ResolvedLogo } from '../logos';
import { isSafeHref, plainField, renderMiniMarkdown } from '../markdown';
import { getNewsletterTheme, type NewsletterTheme } from '../themes';
import { addUtm, displayUrl, slugifyCampaign } from '../utm';

export interface NewsletterImageSize {
  width: number;
  height: number;
}

export interface NewsletterRenderOptions {
  /** Public URL of the email-assets prefix; logos resolve under it and images must sit under it. */
  assetUrlPrefix: string;
  theme?: string;
  /** `YYYY-MM` for the masthead and utm_campaign; falls back to a month in the issue id. */
  month?: string;
  /** utm_campaign override; defaults to `<product>-<take>-<YYYY-MM>`. */
  campaign?: string;
  /** Measured image sizes by src, so portrait art is framed and every image gets a height. */
  images?: Readonly<Record<string, NewsletterImageSize>>;
  logos?: LogoRegistry;
  /** Every variable the sending job fills (default: the per-recipient ones); add `offerEndsAt` when the job has that offer end rule. */
  knownVariables?: readonly string[];
}

export const DEFAULT_LABELS = {
  features: 'Also new',
  siblings: 'From the workshop',
  industry: 'Elsewhere in AI',
  longform: 'The long read',
  fofPick: 'Fair, Open or Free pick',
  oneMoreThing: 'One more thing',
  moreFromUs: 'Before you go',
  readMore: 'Read more',
  watchVideo: 'Watch the video',
};
export type NewsletterLabels = typeof DEFAULT_LABELS;

type BriefKey = (typeof NEWSLETTER_BRIEF_FIELDS)[number];

export const BRIEF_LABELS: ReadonlyArray<readonly [BriefKey, string]> = [
  ['whatsNew', "What's new"],
  ['whoFor', "Who it's for"],
  ['replaces', 'What it replaces'],
  ['offer', 'The offer'],
  ['link', 'Link'],
  ['expires', 'Offer ends'],
];
export const NOT_STATED = 'Not stated';

/** Images taller than this (height / width) render as a framed phone screen, not full width. */
export const PORTRAIT_RATIO = 1.2;
export const PORTRAIT_MAX = { hero: 280, inline: 220 };
const NEWS_LOGO_SIDE_MAX = 48;
const DEFAULT_POWERED_BY_LABEL = 'Powered by';
export const MONO = "'SFMono-Regular', Menlo, Consolas, 'Liberation Mono', monospace";
export const DOT = ' &nbsp;&middot;&nbsp; ';

const MONTH_NAMES = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
];
const MONTH_RE = /(\d{4})-(0[1-9]|1[0-2])/;

export const hasText = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0;
const isImageSrc = (v: unknown): v is string => hasText(v) && !/^\s*(javascript:|vbscript:|data:text\/)/i.test(v);
export const px = (n: number | string) => `${n}px`;
export const sentenceEnd = (text: string) => (/[.!?:]$/.test(text.trim()) ? '' : '.');

/** Drops "1." / "Step 2:" from the front of a step title, since the layout numbers the steps. */
export function unnumbered(title: string): string {
  return title.replace(/^\s*(?:step\s*)?\d+\s*[.):-]\s*/i, '');
}

export function monthLabel(month: string): string {
  const m = month.match(MONTH_RE);
  return m ? `${MONTH_NAMES[Number(m[2]) - 1]} ${m[1]}` : '';
}

export interface ListItem {
  label?: string;
  title: string;
  body: string;
  url: string;
  meta?: string;
  logo?: string;
  logoAlt?: string;
  slot: string;
}

function normalize(issue: NewsletterIssue) {
  const hero = issue.hero ?? {};
  const labels = { ...DEFAULT_LABELS };
  for (const [k, v] of Object.entries(issue.labels ?? {}))
    if (k in labels && hasText(v)) labels[k as keyof NewsletterLabels] = v;
  const s = (v: string | null | undefined) => v ?? '';
  const brief = Object.fromEntries(NEWSLETTER_BRIEF_FIELDS.map(k => [k, s(issue.brief?.[k])])) as Record<
    BriefKey,
    string
  >;
  const p = issue.poweredBy;
  return {
    id: s(issue.id),
    product: s(issue.product),
    take: s(issue.take),
    layout: issue.layout,
    subject: issue.subject,
    preheader: s(issue.preheader),
    title: issue.title,
    subtitle: s(issue.subtitle),
    hero: {
      image: isImageSrc(hero.image) ? hero.image : null,
      rejected: hasText(hero.image) && !isImageSrc(hero.image),
      alt: s(hero.alt),
      caption: s(hero.caption),
      videoUrl: hasText(hero.videoUrl) ? hero.videoUrl : null,
      placeholder: s(hero.placeholder),
      maxWidth: hero.maxWidth ?? null,
      position: hero.position ?? NEWSLETTER_HERO_POSITIONS[0],
    },
    poweredBy:
      p && hasText(p.name)
        ? {
            label: hasText(p.label) ? p.label : DEFAULT_POWERED_BY_LABEL,
            name: p.name,
            url: s(p.url),
            logo: s(p.logo).trim(),
          }
        : null,
    intro: (issue.intro ?? []).filter(hasText),
    anchorSteps: (issue.anchorSteps ?? []).map(st => ({
      title: s(st.title),
      body: s(st.body),
      alt: hasText(st.alt) ? st.alt : unnumbered(s(st.title)),
      image: isImageSrc(st.image) ? st.image : null,
    })),
    brief,
    cta: { label: issue.cta.label, url: issue.cta.url, note: s(issue.cta.note) },
    features: (issue.features ?? []).map(f => ({
      title: s(f.title),
      body: s(f.body),
      alt: s(f.alt),
      url: s(f.url),
      image: isImageSrc(f.image) ? f.image : null,
    })),
    siblings: (issue.siblings ?? []).map(x => ({
      name: s(x.name),
      blurb: s(x.blurb),
      url: s(x.url),
      logo: s(x.logo).trim(),
    })),
    industry: (issue.industry ?? []).map(x => ({
      headline: s(x.headline),
      body: s(x.body),
      url: s(x.url),
      source: s(x.source),
      logo: s(x.logo).trim(),
    })),
    longform: issue.longform
      ? {
          title: s(issue.longform.title),
          blurb: s(issue.longform.blurb),
          url: s(issue.longform.url),
          logo: s(issue.longform.logo).trim(),
        }
      : null,
    fofPick: issue.fofPick
      ? {
          name: s(issue.fofPick.name),
          blurb: s(issue.fofPick.blurb),
          url: s(issue.fofPick.url),
          licence: s(issue.fofPick.licence),
          logo: s(issue.fofPick.logo).trim(),
        }
      : null,
    signoff: { text: s(issue.signoff?.text), name: s(issue.signoff?.name), role: s(issue.signoff?.role) },
    footer: {
      entity: issue.footer.entity,
      postalAddress: issue.footer.postalAddress,
      whySubscribed: s(issue.footer.whySubscribed),
      missionLine: s(issue.footer.missionLine),
    },
    labels,
  };
}
export type NormalizedIssue = ReturnType<typeof normalize>;

export interface RenderContext {
  issue: NormalizedIssue;
  theme: NewsletterTheme;
  labels: NewsletterLabels;
  month: string;
  dark: boolean;
  images: Readonly<Record<string, NewsletterImageSize>>;
  problems: NewsletterProblem[];
  tag: (url: string, slot: string) => string;
  /** The tagged link target, or undefined (with a `relative_link` error) when `url` cannot be a link. */
  href: (url: string, slot: string) => string | undefined;
  /** The slot's logo, or undefined (with an `unknown_logo` warning) so the slot falls back to text. */
  logo: (key: string, options?: { mark?: boolean }) => ResolvedLogo | undefined;
}

/** A link target the renderer drops to plain text; renderNewsletterIssue dedupes the html and text reports. */
export function unsafeLinkProblem(url: string, slot: string): NewsletterProblem {
  return {
    severity: 'error',
    code: 'relative_link',
    message: `Link "${url}" is relative or unsupported and renders as plain text; links must be absolute https URLs`,
    where: slot,
  };
}

/** An image src the renderer leaves out (script or text data URL); readiness only scans the html, so report it here. */
function rejectedImageProblems(issue: NewsletterIssue): NewsletterProblem[] {
  const problems: NewsletterProblem[] = [];
  const check = (src: string | null | undefined, where: string) => {
    if (hasText(src) && !isImageSrc(src))
      problems.push({
        severity: 'error',
        code: 'relative_image',
        message: `Image "${src}" uses an unsupported scheme and is left out; images must be absolute https URLs`,
        where,
      });
  };
  check(issue.hero?.image, 'hero.image');
  (issue.anchorSteps ?? []).forEach((st, i) => check(st.image, `anchorSteps.${i}.image`));
  (issue.features ?? []).forEach((f, i) => check(f.image, `features.${i}.image`));
  return problems;
}

export function createContext(issue: NewsletterIssue, options: NewsletterRenderOptions): RenderContext {
  const n = normalize(issue);
  const month = (options.month ?? '').match(MONTH_RE)?.[0] ?? n.id.match(MONTH_RE)?.[0] ?? '';
  const campaign = options.campaign ?? slugifyCampaign([n.product, n.take, month].filter(Boolean).join('-'));
  const theme = getNewsletterTheme(options.theme);
  const dark = theme.scheme === 'dark';
  const problems: NewsletterProblem[] = rejectedImageProblems(issue);
  const tag = (url: string, slot: string) => addUtm(url, { campaign, content: slot });
  return {
    issue: n,
    theme,
    labels: n.labels,
    month,
    dark,
    images: options.images ?? {},
    problems,
    tag,
    href: (url, slot) => {
      if (isSafeHref(url)) return tag(url, slot);
      problems.push(unsafeLinkProblem(url, slot));
      return undefined;
    },
    logo: (key, { mark = true } = {}) => {
      if (!key) return undefined;
      const found = resolveLogo(key, { assetUrlPrefix: options.assetUrlPrefix, dark, mark, registry: options.logos });
      if (!found)
        problems.push({
          severity: 'warning',
          code: 'unknown_logo',
          message: `Logo "${key}" is not in the logo registry; the name is set as text instead`,
          where: key,
        });
      return found;
    },
  };
}

/** True when the hero follows the first intro paragraph and the credit line moves above the title. */
export const heroAfterIntro = (n: NormalizedIssue) =>
  n.layout !== 'brief' && n.hero.position === 'after-first-paragraph';

/** Siblings, long read, FOF pick and news as one ordered list (the letter's closing list, the brief's "one more thing"). */
export function extraItems(n: NormalizedIssue, labels: NewsletterLabels): ListItem[] {
  const items: ListItem[] = [];
  n.siblings.forEach((x, i) =>
    items.push({
      label: labels.siblings,
      title: x.name,
      body: x.blurb,
      url: x.url,
      logo: x.logo,
      logoAlt: x.name,
      slot: `sibling-${i + 1}`,
    })
  );
  if (n.longform)
    items.push({
      label: labels.longform,
      title: n.longform.title,
      body: n.longform.blurb,
      url: n.longform.url,
      logo: n.longform.logo,
      slot: 'longform',
    });
  if (n.fofPick)
    items.push({
      label: labels.fofPick,
      title: n.fofPick.name,
      body: n.fofPick.blurb,
      url: n.fofPick.url,
      meta: n.fofPick.licence,
      logo: n.fofPick.logo,
      logoAlt: n.fofPick.name,
      slot: 'fof-pick',
    });
  n.industry.forEach((x, i) =>
    items.push({
      label: labels.industry,
      title: x.headline,
      body: x.body,
      url: x.url,
      meta: x.source,
      logo: x.logo,
      slot: `industry-${i + 1}`,
    })
  );
  return items;
}

interface ParagraphOptions {
  size?: number;
  line?: number;
  color?: string;
  font?: string;
  margin?: string;
  weight?: number;
  align?: string;
  extra?: string;
}

export function paragraph(ctx: RenderContext, html: string, o: ParagraphOptions = {}): string {
  const t = ctx.theme;
  const { size = 16, line = 26, margin = '0 0 16px', weight = 400, align = 'left', extra = '' } = o;
  return `<p style="margin:${margin};font-family:${o.font ?? t.fontBody};font-size:${px(size)};line-height:${px(line)};font-weight:${weight};color:${o.color ?? t.ink};text-align:${align};${extra}">${html}</p>`;
}

export function inline(ctx: RenderContext, source: string, slot: string, { color }: { color?: string } = {}): string {
  return renderMiniMarkdown(source, {
    tag: ctx.tag,
    slot,
    onUnsafeHref: href => ctx.problems.push(unsafeLinkProblem(href, slot)),
    linkStyle: `color:${color ?? ctx.theme.link};text-decoration:underline;`,
  });
}

/** `inner` wrapped in a tagged link, or bare when there is no usable URL. */
export function anchor(ctx: RenderContext, url: string | null, slot: string, inner: string, style: string): string {
  const href = hasText(url) ? ctx.href(url, slot) : undefined;
  if (!href) return inner;
  return `<a href="${escapeHtml(href)}" target="_blank" style="${style}">${inner}</a>`;
}

export function row(
  content: string,
  {
    padding = '0 40px',
    className = 'nl-pad',
    align = 'left',
    extra = '',
  }: { padding?: string; className?: string; align?: string; extra?: string } = {}
): string {
  return `<tr><td class="${className}" align="${align}" style="padding:${padding};text-align:${align};${extra}">${content}</td></tr>`;
}

export function presentation(
  inner: string,
  { width = '100%', align = '', extra = '' }: { width?: string; align?: string; extra?: string } = {}
): string {
  const alignAttr = align ? ` align="${align}"` : '';
  return `<table role="presentation" width="${width}"${alignAttr} border="0" cellspacing="0" cellpadding="0" style="width:${width === '100%' ? '100%' : px(width)};border-collapse:collapse;${extra}">${inner}</table>`;
}

export function sectionLabel(
  ctx: RenderContext,
  text: string,
  { align = 'left', color }: { align?: string; color?: string } = {}
): string {
  const t = ctx.theme;
  return paragraph(ctx, escapeHtml(text), {
    size: 12,
    line: 16,
    weight: 700,
    font: t.fontLabel,
    color: color ?? t.accent,
    margin: '0 0 16px',
    align,
    extra: 'letter-spacing:0.12em;text-transform:uppercase;',
  });
}

export function button(ctx: RenderContext, { full = false, size = 16, align = 'left' } = {}): string {
  const t = ctx.theme;
  const { cta } = ctx.issue;
  const href = ctx.href(cta.url, 'cta');
  const hrefAttrs = href ? `href="${escapeHtml(href)}" target="_blank" ` : '';
  const pad = full ? '18px 24px' : '15px 30px';
  const link = `<a ${hrefAttrs}style="display:${full ? 'block' : 'inline-block'};padding:${pad};font-family:${t.fontBody};font-size:${px(size)};line-height:${px(size + 4)};font-weight:700;color:${t.onAccent};text-decoration:none;border-radius:${px(t.buttonRadius)};text-align:center;">${escapeHtml(plainField(cta.label))}</a>`;
  const cell = `<tr><td align="center" bgcolor="${t.accent}" style="background-color:${t.accent};border-radius:${px(t.buttonRadius)};">${link}</td></tr>`;
  // No align="left": on a table it floats, and the note below would wrap beside the button.
  const alignAttr = align === 'center' ? 'align="center" ' : '';
  return `<table role="presentation" border="0" cellspacing="0" cellpadding="0" ${full ? 'width="100%" ' : ''}${alignAttr}style="border-collapse:separate;${full ? 'width:100%;' : ''}${align === 'center' ? 'margin:0 auto;' : ''}">${cell}</table>`;
}

export function ctaNote(ctx: RenderContext, align = 'left'): string {
  const { note } = ctx.issue.cta;
  if (!hasText(note)) return '';
  return paragraph(ctx, inline(ctx, note, 'cta'), {
    size: 13,
    line: 20,
    color: ctx.theme.muted,
    margin: '12px 0 0',
    align,
  });
}

/**
 * An image sized for its slot. Landscape art fills `full`; portrait art (a phone screenshot) is
 * centred at `portraitMax` inside a thin frame. Width is always explicit for Outlook, height when
 * the size is known; `maxWidth` overrides the rule.
 */
export function picture(
  ctx: RenderContext,
  o: {
    src: string;
    alt: string;
    full: number;
    portraitMax: number;
    maxWidth?: number | null;
    radius?: number;
    href?: string | null;
    slot?: string;
  }
): { html: string; narrow: boolean } {
  const t = ctx.theme;
  const { src, full, radius = 0 } = o;
  const dims = Object.prototype.hasOwnProperty.call(ctx.images, src) ? ctx.images[src] : undefined;
  const known = !!dims && dims.width > 0 && dims.height > 0;
  const portrait = known && dims.height / dims.width > PORTRAIT_RATIO;
  const width = Math.round(Math.min(full, o.maxWidth ?? (portrait ? o.portraitMax : full)));
  const height = known ? ` height="${Math.round((width * dims.height) / dims.width)}"` : '';
  const frame = portrait
    ? `border:1px solid ${t.frame};border-radius:${px(width >= 260 ? 22 : 16)};`
    : `border:0;border-radius:${px(radius)};`;
  const img = `<img${width >= full ? ' class="nl-img"' : ''} src="${escapeHtml(src)}" width="${width}"${height} alt="${escapeHtml(plainField(o.alt))}" style="display:block;width:100%;max-width:${px(width)};height:auto;margin:0 auto;outline:none;text-decoration:none;${frame}" />`;
  const linked = anchor(ctx, o.href ?? null, o.slot ?? '', img, 'display:block;text-decoration:none;');
  if (width >= full) return { html: linked, narrow: false };
  return { html: presentation(`<tr><td align="center" style="text-align:center;">${linked}</td></tr>`), narrow: true };
}

export function placeholderBox(ctx: RenderContext, text: string, { height = 240 } = {}): string {
  const t = ctx.theme;
  const label = paragraph(ctx, 'Image placeholder', {
    size: 11,
    line: 16,
    weight: 700,
    font: MONO,
    color: t.muted,
    margin: '0 0 10px',
    align: 'center',
    extra: 'letter-spacing:0.16em;text-transform:uppercase;',
  });
  const body = paragraph(ctx, escapeHtml(plainField(text) || 'Art to come.'), {
    size: 15,
    line: 22,
    margin: '0',
    align: 'center',
  });
  return presentation(
    `<tr><td align="center" valign="middle" height="${height}" style="height:${px(height)};padding:24px 28px;background-color:${t.placeholderBg};border:2px dashed ${t.placeholderLine};border-radius:${px(t.cardRadius)};text-align:center;">${label}${body}</td></tr>`,
    { extra: 'border-collapse:separate;' }
  );
}

export function captionLine(ctx: RenderContext, { align = 'left', padded = true } = {}): string {
  const t = ctx.theme;
  const { hero } = ctx.issue;
  const notes: string[] = [];
  if (hero.image && hasText(hero.caption)) notes.push(inline(ctx, hero.caption, 'hero'));
  if (hero.videoUrl)
    notes.push(
      anchor(
        ctx,
        hero.videoUrl,
        'hero-video',
        escapeHtml(ctx.labels.watchVideo),
        `color:${t.link};font-weight:700;text-decoration:underline;`
      )
    );
  if (!notes.length) return '';
  const p = paragraph(ctx, notes.join(DOT), { size: 13, line: 19, color: t.muted, margin: '0', align });
  return padded ? row(p, { padding: '12px 40px 0', align }) : p;
}

/** Hero for dispatch and brief: full-bleed art, a framed phone screen on a panel, or the placeholder. */
export function heroRows(ctx: RenderContext, { placeholderHeight = 260, captionAlign = 'left' } = {}): string {
  const t = ctx.theme;
  const { hero } = ctx.issue;
  if (!hero.image)
    return [
      row(placeholderBox(ctx, hero.placeholder, { height: placeholderHeight }), { padding: '0 40px' }),
      captionLine(ctx, { align: captionAlign }),
    ].join('\n');
  const pic = picture(ctx, {
    src: hero.image,
    alt: hero.alt,
    full: 600,
    portraitMax: PORTRAIT_MAX.hero,
    maxWidth: hero.maxWidth,
    href: hero.videoUrl,
    slot: 'hero-video',
  });
  if (!pic.narrow)
    return [row(pic.html, { padding: '0', className: 'nl-bleed' }), captionLine(ctx, { align: captionAlign })].join(
      '\n'
    );
  const caption = captionLine(ctx, { align: 'center', padded: false });
  const inner = `${pic.html}${caption ? `<div style="height:14px;line-height:14px;font-size:0;">&nbsp;</div>${caption}` : ''}`;
  return row(inner, { padding: '30px 40px 26px', align: 'center', extra: `background-color:${t.panel};` });
}

export function briefValue(ctx: RenderContext, key: BriefKey, { color }: { color?: string } = {}): string {
  const t = ctx.theme;
  const { brief } = ctx.issue;
  if (!hasText(brief[key])) return `<span style="color:${t.muted};font-style:italic;">${NOT_STATED}</span>`;
  if (key === 'link')
    return anchor(
      ctx,
      brief.link,
      'in-brief',
      escapeHtml(displayUrl(brief.link)),
      `color:${color ?? t.link};text-decoration:underline;word-break:break-all;`
    );
  return inline(ctx, brief[key], 'in-brief');
}

/** Label/value rows: the dispatch and letter In brief block. */
export function briefRows(ctx: RenderContext, { size = 15, line = 22, labelWidth = 136 } = {}): string {
  const t = ctx.theme;
  const rows = BRIEF_LABELS.map(([key, label], i) => {
    const border = i === 0 ? '' : `border-top:1px solid ${t.rule};`;
    const labelCell = `<td class="nl-stack nl-brief-label" width="${labelWidth}" valign="top" style="width:${px(labelWidth)};padding:10px 16px 10px 0;${border}font-family:${t.fontLabel};font-size:12px;line-height:${px(line)};font-weight:700;letter-spacing:0.04em;color:${t.muted};">${escapeHtml(label)}</td>`;
    const valueCell = `<td class="nl-stack nl-brief-value" valign="top" style="padding:10px 0;${border}font-family:${t.fontBody};font-size:${px(size)};line-height:${px(line)};color:${t.ink};">${briefValue(ctx, key)}</td>`;
    return `<tr>${labelCell}${valueCell}</tr>`;
  });
  return presentation(rows.join(''));
}

export function boxed(
  ctx: RenderContext,
  inner: string,
  o: { background?: string; border?: string; padding?: string; radius?: number } = {}
): string {
  const t = ctx.theme;
  return presentation(
    `<tr><td class="nl-box" style="padding:${o.padding ?? '22px 24px'};background-color:${o.background ?? t.panel};border:${o.border ?? `1px solid ${t.rule}`};border-radius:${px(o.radius ?? t.cardRadius)};">${inner}</td></tr>`,
    { extra: 'border-collapse:separate;' }
  );
}

export function headline(
  ctx: RenderContext,
  o: { size: number; line: number; align?: string; font?: string; className?: string }
): string {
  const t = ctx.theme;
  const { align = 'left', className = 'nl-h1' } = o;
  return `<h1 class="${className}" style="margin:0;font-family:${o.font ?? t.fontHead};font-size:${px(o.size)};line-height:${px(o.line)};font-weight:800;letter-spacing:-0.01em;color:${t.ink};text-align:${align};">${inline(ctx, ctx.issue.title, 'title', { color: t.ink })}</h1>`;
}

function wordmark(ctx: RenderContext, { size }: { size?: number } = {}): string {
  const t = ctx.theme;
  const w = t.wordmark;
  const s = size ?? w.size;
  const name = w.upper ? t.name.toUpperCase() : t.name;
  return `<span style="font-family:${w.font};font-size:${px(s)};line-height:${px(s + 6)};font-weight:${w.weight};letter-spacing:${w.tracking};color:${t.ink};">${escapeHtml(name)}</span>`;
}

/** A logo `<img>` whose artwork is `height` px tall, at the file's proportions, with explicit width and height. */
export function logoImg(
  logo: ResolvedLogo,
  o: { height: number; alt: string; inline?: boolean; center?: boolean; extra?: string }
): string {
  const { width, height } = logoBox(logo, o.height);
  const place = o.inline
    ? 'display:inline-block;vertical-align:middle;margin:0 8px 2px 0;'
    : `display:block;${o.center ? 'margin:0 auto;' : ''}${o.extra ?? ''}`;
  return `<img src="${escapeHtml(logo.src)}" width="${width}" height="${height}" alt="${escapeHtml(plainField(o.alt))}" style="${place}width:${px(width)};height:${px(height)};max-width:${px(width)};border:0;outline:none;text-decoration:none;" />`;
}

/** Alt text for a slot logo: the item's own name, else the logo's display name, else its key. */
export function logoAlt(logo: ResolvedLogo | undefined, key: string, name?: string): string {
  return hasText(name) ? name : hasText(logo?.name) ? logo.name : key;
}

/** `logo` as an inline image before a title, linked like the title; '' when there is no file. */
export function inlineLogo(ctx: RenderContext, item: ListItem, height = LOGO_HEIGHT.inline): string {
  const logo = ctx.logo(item.logo ?? '');
  if (!logo) return '';
  const img = logoImg(logo, { height, alt: logoAlt(logo, item.logo ?? '', item.logoAlt), inline: true });
  return anchor(ctx, item.url, item.slot, img, 'text-decoration:none;');
}

export function inlineTable(cells: string, { center = false } = {}): string {
  const align = center ? ' align="center"' : '';
  return `<table role="presentation" border="0" cellspacing="0" cellpadding="0"${align} style="border-collapse:collapse;${center ? 'margin:0 auto;' : ''}"><tr>${cells}</tr></table>`;
}

/** The masthead: the theme's logo with the product name as alt text, or the text wordmark when there is none. */
export function brand(ctx: RenderContext, { size, align = 'left' }: { size?: number; align?: string } = {}): string {
  const t = ctx.theme;
  const logo = ctx.logo(t.logoKey, { mark: false });
  if (!logo) return wordmark(ctx, { size });
  const center = align === 'center';
  if (carriesName(logo)) return logoImg(logo, { height: LOGO_HEIGHT.masthead, alt: t.name, center });
  const img = logoImg(logo, { height: LOGO_HEIGHT.masthead, alt: t.name });
  return inlineTable(
    `<td valign="middle" style="padding:0 10px 0 0;line-height:0;">${img}</td><td valign="middle">${wordmark(ctx, { size })}</td>`,
    { center }
  );
}

/** The quiet credit line: the label and the vendor's logo, linked; the name as text when there is no logo file. */
function poweredByHtml(ctx: RenderContext, { align = 'left' } = {}): string {
  const t = ctx.theme;
  const p = ctx.issue.poweredBy;
  if (!p) return '';
  const small = `font-family:${t.fontBody};font-size:12px;line-height:18px;color:${t.muted};`;
  const linkedName = anchor(
    ctx,
    p.url,
    'powered-by',
    escapeHtml(plainField(p.name)),
    `color:${t.muted};text-decoration:underline;`
  );
  const label = `<td valign="middle" style="padding:0 8px 0 0;${small}white-space:nowrap;">${escapeHtml(plainField(p.label))}</td>`;
  const logo = ctx.logo(p.logo, { mark: false });
  if (!logo)
    return inlineTable(`${label}<td valign="middle" style="${small}">${linkedName}</td>`, {
      center: align === 'center',
    });
  const img = anchor(
    ctx,
    p.url,
    'powered-by',
    logoImg(logo, { height: LOGO_HEIGHT.poweredBy, alt: p.name }),
    'display:inline-block;text-decoration:none;'
  );
  const named = carriesName(logo) ? '' : `<td valign="middle" style="padding:0 0 0 6px;${small}">${linkedName}</td>`;
  return inlineTable(`${label}<td valign="middle" style="line-height:0;">${img}</td>${named}`, {
    center: align === 'center',
  });
}

/** The credit line as its own row, under the hero and its caption. */
export function poweredByRow(ctx: RenderContext, { align = 'left' } = {}): string {
  const html = poweredByHtml(ctx, { align });
  return html ? row(html, { padding: '12px 40px 0', align }) : '';
}

/** The credit line inside a text column, under the subtitle when there is no hero image. */
export function poweredByBlock(ctx: RenderContext, { align = 'left', margin = '14px 0 0' } = {}): string {
  const html = poweredByHtml(ctx, { align });
  return html ? `<div style="margin:${margin};">${html}</div>` : '';
}

/** A news item's text with its logo: a small mark left of the headline, or a wide wordmark above it. */
export function newsWithLogo(
  ctx: RenderContext,
  item: { url: string; logo: string },
  slot: string,
  text: string
): string {
  const logo = ctx.logo(item.logo);
  if (!logo) return text;
  const box = logoBox(logo, LOGO_HEIGHT.news);
  const beside = box.width <= NEWS_LOGO_SIDE_MAX;
  // Built-in clear space would push the artwork below the headline's first line; pull it back up.
  const lift = beside ? Math.round((box.height - LOGO_HEIGHT.news) / 2) : 0;
  const img = anchor(
    ctx,
    item.url,
    slot,
    logoImg(logo, {
      height: beside ? LOGO_HEIGHT.news : LOGO_HEIGHT.newsWordmark,
      alt: logoAlt(logo, item.logo),
      extra: lift > 0 ? `margin-top:-${px(lift)};` : '',
    }),
    'display:inline-block;text-decoration:none;'
  );
  if (!beside) return `<div style="margin:0 0 10px;line-height:0;">${img}</div>${text}`;
  return presentation(
    `<tr><td class="nl-stack nl-logo-cell" width="${box.width}" valign="top" style="width:${px(box.width)};padding:2px 12px 0 0;line-height:0;">${img}</td><td class="nl-stack" valign="top">${text}</td></tr>`
  );
}

export function signoffHtml(
  ctx: RenderContext,
  { size = 16, line = 26, font }: { size?: number; line?: number; font?: string } = {}
): string {
  const s = ctx.issue.signoff;
  const parts: string[] = [];
  if (hasText(s.text))
    parts.push(paragraph(ctx, inline(ctx, s.text, 'signoff'), { size, line, font, margin: '0 0 18px' }));
  parts.push(paragraph(ctx, inline(ctx, s.name, 'signoff'), { size, line: line - 2, font, weight: 700, margin: '0' }));
  if (hasText(s.role))
    parts.push(
      paragraph(ctx, inline(ctx, s.role, 'signoff'), { size: 14, line: 20, color: ctx.theme.muted, margin: '2px 0 0' })
    );
  return parts.join('');
}

/** Legal footer. The campaign send fills {{unsubscribeUrl}}; it adds no unsubscribe link of its own. */
function footerRows(ctx: RenderContext): string {
  const t = ctx.theme;
  const f = ctx.issue.footer;
  const small = { size: 12, line: 19, color: t.muted, align: 'center', margin: '0 0 12px' };
  const quiet = (source: string) => inline(ctx, source, 'footer', { color: t.muted });
  const inner = [
    hasText(f.missionLine)
      ? paragraph(ctx, inline(ctx, f.missionLine, 'footer', { color: t.ink }), {
          ...small,
          size: 13,
          line: 20,
          weight: 700,
          color: t.ink,
          margin: '0 0 14px',
        })
      : '',
    hasText(f.whySubscribed)
      ? paragraph(ctx, `<strong>Why are you getting this email?</strong> ${quiet(f.whySubscribed)}`, small)
      : '',
    paragraph(
      ctx,
      `<a href="{{unsubscribeUrl}}" target="_blank" style="color:${t.muted};text-decoration:underline;">Unsubscribe</a>`,
      small
    ),
    paragraph(ctx, `${quiet(f.entity)} &middot; ${quiet(f.postalAddress)}`, { ...small, margin: '0' }),
  ].join('');
  return row(inner, { padding: '30px 40px 44px', align: 'center' });
}

/**
 * The full document. No hidden preheader div: the campaign render injects one after `<body>` from
 * the template's preheader field (server-utils email/renderCampaign.ts), so adding it here would double it.
 */
export function documentShell(ctx: RenderContext, { width, rows }: { width: number; rows: string[] }): string {
  const t = ctx.theme;
  const scheme = `${t.scheme} only`;
  return `<!DOCTYPE html>
<html lang="en" dir="ltr" xmlns="http://www.w3.org/1999/xhtml" xmlns:v="urn:schemas-microsoft-com:vml" xmlns:o="urn:schemas-microsoft-com:office:office">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="X-UA-Compatible" content="IE=edge">
<meta name="x-apple-disable-message-reformatting">
<meta name="format-detection" content="telephone=no, date=no, address=no, email=no, url=no">
<meta name="color-scheme" content="${scheme}">
<meta name="supported-color-schemes" content="${scheme}">
<title>${escapeHtml(plainField(ctx.issue.subject))}</title>
<!--[if mso]><noscript><xml><o:OfficeDocumentSettings><o:PixelsPerInch>96</o:PixelsPerInch></o:OfficeDocumentSettings></xml></noscript><![endif]-->
<style>
  :root { color-scheme: ${scheme}; supported-color-schemes: ${scheme}; }
  body { margin: 0 !important; padding: 0 !important; width: 100% !important; -webkit-text-size-adjust: 100%; -ms-text-size-adjust: 100%; }
  table, td { mso-table-lspace: 0pt; mso-table-rspace: 0pt; }
  img { -ms-interpolation-mode: bicubic; }
  a[x-apple-data-detectors] { color: inherit !important; text-decoration: none !important; }
  @media only screen and (max-width: 620px) {
    .nl-outer { padding: 0 !important; }
    .nl-container { width: 100% !important; max-width: 100% !important; }
    .nl-pad { padding-left: 22px !important; padding-right: 22px !important; }
    .nl-inset { padding-left: 18px !important; padding-right: 18px !important; }
    .nl-box { padding-left: 18px !important; padding-right: 18px !important; }
    .nl-stack { display: block !important; width: 100% !important; max-width: 100% !important; box-sizing: border-box !important; }
    .nl-col { padding: 0 0 20px 0 !important; }
    .nl-brief-label { padding: 12px 0 2px 0 !important; }
    .nl-brief-value { padding: 0 0 12px 0 !important; border-top: 0 !important; }
    .nl-cell { padding: 14px 0 !important; border-left: 0 !important; }
    .nl-cell-2 { border-top: 1px solid ${t.rule} !important; }
    .nl-logo-cell { padding: 0 0 10px 0 !important; }
    .nl-h1 { font-size: 27px !important; line-height: 33px !important; }
    .nl-h1-big { font-size: 30px !important; line-height: 36px !important; }
    .nl-img { width: 100% !important; height: auto !important; }
  }
</style>
</head>
<body style="margin:0;padding:0;width:100%;background-color:${t.canvas};">
<table role="presentation" width="100%" border="0" cellspacing="0" cellpadding="0" bgcolor="${t.canvas}" style="width:100%;background-color:${t.canvas};border-collapse:collapse;">
<tr><td class="nl-outer" align="center" style="padding:24px 12px;">
<!--[if mso]><table role="presentation" width="${width}" align="center" border="0" cellspacing="0" cellpadding="0"><tr><td><![endif]-->
<table role="presentation" class="nl-container" width="${width}" border="0" cellspacing="0" cellpadding="0" style="width:100%;max-width:${px(width)};margin:0 auto;border-collapse:collapse;">
<tr><td bgcolor="${t.paper}" style="background-color:${t.paper};border:1px solid ${t.paperBorder};">
${presentation(`\n${rows.filter(Boolean).join('\n')}\n`)}
</td></tr>
${footerRows(ctx)}
</table>
<!--[if mso]></td></tr></table><![endif]-->
</td></tr>
</table>
</body>
</html>
`;
}

export function stepBadge(ctx: RenderContext, number: number): string {
  const t = ctx.theme;
  return `<td width="40" valign="top" style="width:40px;padding:0 12px 0 0;"><table role="presentation" border="0" cellspacing="0" cellpadding="0" style="border-collapse:separate;"><tr><td align="center" valign="middle" width="28" height="28" bgcolor="${t.accent}" style="width:28px;height:28px;background-color:${t.accent};border-radius:14px;font-family:${t.fontBody};font-size:14px;line-height:28px;font-weight:800;color:${t.onAccent};text-align:center;">${number}</td></tr></table></td>`;
}

export function moreLink(ctx: RenderContext, url: string, slot: string, label: string): string {
  return anchor(
    ctx,
    url,
    slot,
    `${escapeHtml(label)} &rarr;`,
    `color:${ctx.theme.link};font-weight:700;text-decoration:none;word-break:break-word;`
  );
}
