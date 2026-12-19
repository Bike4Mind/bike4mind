import { plainField, toPlainText } from '../markdown';
import {
  BRIEF_LABELS,
  NOT_STATED,
  extraItems,
  hasText,
  heroAfterIntro,
  monthLabel,
  sentenceEnd,
  unnumbered,
  type ListItem,
  type NewsletterLabels,
  type NormalizedIssue,
  type RenderContext,
  unsafeLinkProblem,
} from './shared';

const WIDTH = 72;

type Block =
  | { type: 'lede'; text: string }
  | { type: 'image'; videoUrl: string | null }
  | { type: 'poweredBy' }
  | { type: 'para'; text: string }
  | { type: 'steps'; items: NormalizedIssue['anchorSteps'] }
  | { type: 'cta' }
  | { type: 'list'; heading: string; style: 'full' | 'line' | 'title' | 'extra'; items: ListItem[] }
  | { type: 'oneMore'; item: ListItem }
  | { type: 'signoff' };

/** The text body after the title and In brief block, following each layout's content choices. */
function bodyBlocks(n: NormalizedIssue, labels: NewsletterLabels): Block[] {
  const blocks: Block[] = [];
  if (hasText(n.subtitle)) blocks.push({ type: 'lede', text: n.subtitle });
  // The credit follows the hero (or the subtitle when there is no hero image); with the hero after
  // the first paragraph it sits under the title instead (see renderText).
  const credit = n.poweredBy && !heroAfterIntro(n);
  if (credit && !n.hero.image) blocks.push({ type: 'poweredBy' });
  const heroBlocks: Block[] = [{ type: 'image', videoUrl: n.hero.videoUrl }];
  if (credit && n.hero.image) heroBlocks.push({ type: 'poweredBy' });
  if (n.layout !== 'letter') blocks.push(...heroBlocks);
  n.intro.forEach((text, i) => {
    blocks.push({ type: 'para', text });
    if (n.layout === 'letter' && i === 0) blocks.push(...heroBlocks);
  });
  if (n.anchorSteps.length && n.layout !== 'brief') blocks.push({ type: 'steps', items: n.anchorSteps });
  blocks.push({ type: 'cta' });

  const features: ListItem[] = n.features.map((f, i) => ({
    title: f.title,
    body: f.body,
    url: f.url,
    slot: `feature-${i + 1}`,
  }));
  const featureStyle = ({ dispatch: 'full', letter: 'line', brief: 'title' } as const)[n.layout];
  if (features.length) blocks.push({ type: 'list', heading: labels.features, style: featureStyle, items: features });

  if (n.layout === 'dispatch') {
    if (n.siblings.length)
      blocks.push({
        type: 'list',
        heading: labels.siblings,
        style: 'line',
        items: n.siblings.map((s, i) => ({ title: s.name, body: s.blurb, url: s.url, slot: `sibling-${i + 1}` })),
      });
    if (n.industry.length)
      blocks.push({
        type: 'list',
        heading: labels.industry,
        style: 'full',
        items: n.industry.map((x, i) => ({
          title: x.headline,
          body: x.body,
          url: x.url,
          meta: x.source,
          slot: `industry-${i + 1}`,
        })),
      });
    if (n.longform)
      blocks.push({
        type: 'list',
        heading: labels.longform,
        style: 'line',
        items: [{ title: n.longform.title, body: n.longform.blurb, url: n.longform.url, slot: 'longform' }],
      });
    if (n.fofPick)
      blocks.push({
        type: 'list',
        heading: labels.fofPick,
        style: 'line',
        items: [
          {
            title: n.fofPick.name,
            body: n.fofPick.blurb,
            url: n.fofPick.url,
            meta: n.fofPick.licence,
            slot: 'fof-pick',
          },
        ],
      });
    blocks.push({ type: 'signoff' });
  } else if (n.layout === 'letter') {
    blocks.push({ type: 'signoff' });
    const extras = extraItems(n, labels);
    if (extras.length) blocks.push({ type: 'list', heading: labels.moreFromUs, style: 'extra', items: extras });
  } else {
    const [first] = extraItems(n, labels);
    if (first) blocks.push({ type: 'oneMore', item: first });
    blocks.push({ type: 'signoff' });
  }
  return blocks;
}

function wrap(text: string, o: { width?: number; indent?: string; first?: string } = {}): string {
  const { width = WIDTH, indent = '' } = o;
  const first = o.first ?? indent;
  const lines: string[] = [];
  for (const para of text.split('\n')) {
    const words = para.split(/\s+/).filter(Boolean);
    let line = first;
    let filled = false;
    for (const word of words) {
      if (filled && line.length + 1 + word.length > width) {
        lines.push(line);
        line = indent + word;
      } else line += (filled ? ' ' : '') + word;
      filled = true;
    }
    lines.push(filled ? line : first.trimEnd());
  }
  return lines.join('\n');
}

const textHeading = (text: string) => {
  const upper = text.toUpperCase();
  return `${upper}\n${'-'.repeat(Math.min(upper.length, WIDTH))}`;
};

/** The plain-text MIME part: title, the In brief block, then the issue, wrapped at 72 columns. */
export function renderNewsletterText(ctx: RenderContext): string {
  const { issue: n, labels } = ctx;
  const t = (source: string, slot: string) =>
    toPlainText(source, { tag: ctx.tag, slot, onUnsafeHref: href => ctx.problems.push(unsafeLinkProblem(href, slot)) });
  // The credit and its URL stay on one line, as other unbreakable URLs do.
  const creditLine = () => {
    const p = n.poweredBy!;
    const url = (hasText(p.url) && ctx.href(p.url, 'powered-by')) || '';
    const text = `${plainField(p.label)} ${plainField(p.name)}`;
    return url ? `${text} (${url})` : wrap(text);
  };

  const title = wrap(plainField(n.title));
  const longest = Math.max(...title.split('\n').map(l => l.length));
  const out = [`${title}\n${'='.repeat(longest)}`];
  if (n.poweredBy && heroAfterIntro(n)) out.push(creditLine());

  const pad = Math.max(...BRIEF_LABELS.map(([, label]) => label.length)) + 3;
  const brief = BRIEF_LABELS.map(([key, label]) => {
    const raw = n.brief[key];
    const value =
      key === 'link' && hasText(raw)
        ? (ctx.href(raw, 'in-brief') ?? plainField(raw))
        : t(hasText(raw) ? raw : NOT_STATED, 'in-brief');
    return wrap(value, { first: `${label}:`.padEnd(pad), indent: ' '.repeat(pad) });
  });
  out.push(`IN BRIEF\n${brief.join('\n')}`, '-'.repeat(WIDTH));
  out.push([ctx.theme.name, monthLabel(ctx.month)].filter(Boolean).join(' \u00b7 '));

  const listItem = (item: ListItem, style: string) => {
    const head = t(item.title, item.slot);
    const url = (hasText(item.url) && ctx.href(item.url, item.slot)) || '';
    if (style === 'title') return wrap(`- ${head}${url ? ` <${url}>` : ''}`, { indent: '  ' });
    if (style === 'full') {
      const lines = [wrap(head), wrap(t(item.body, item.slot))];
      if (item.meta) lines.push(wrap(`Source: ${t(item.meta, item.slot)}`));
      if (url) lines.push(`${labels.readMore}: ${url}`);
      return lines.join('\n');
    }
    const prefix = style === 'extra' ? `${item.label}: ` : '';
    const meta = item.meta ? ` (${t(item.meta, item.slot)})` : '';
    return wrap(
      `${prefix}${head}${meta}${sentenceEnd(`${head}${meta}`)} ${t(item.body, item.slot)}${url ? ` <${url}>` : ''}`
    );
  };

  for (const block of bodyBlocks(n, labels)) {
    switch (block.type) {
      case 'lede':
        out.push(wrap(t(block.text, 'subtitle')));
        break;
      case 'image':
        if (block.videoUrl) {
          const video = ctx.href(block.videoUrl, 'hero-video');
          if (video) out.push(`${labels.watchVideo}: ${video}`);
        }
        break;
      case 'poweredBy':
        out.push(creditLine());
        break;
      case 'para':
        out.push(wrap(t(block.text, 'intro')));
        break;
      case 'steps':
        out.push(
          block.items
            .map((step, i) => {
              const slot = `step-${i + 1}`;
              const head = wrap(t(unnumbered(step.title), slot), { first: `${i + 1}. `, indent: '   ' });
              return `${head}\n${wrap(t(step.body, slot), { indent: '   ' })}`;
            })
            .join('\n\n')
        );
        break;
      case 'cta': {
        const ctaUrl = ctx.href(n.cta.url, 'cta');
        const lines = [`[ ${plainField(n.cta.label)} ]`, ...(ctaUrl ? [ctaUrl] : [])];
        if (hasText(n.cta.note)) lines.push(wrap(t(n.cta.note, 'cta')));
        out.push(lines.join('\n'));
        break;
      }
      case 'list':
        out.push(
          `${textHeading(block.heading)}\n\n${block.items.map(item => listItem(item, block.style)).join('\n\n')}`
        );
        break;
      case 'oneMore': {
        const { item } = block;
        const href = hasText(item.url) ? ctx.href(item.url, item.slot) : undefined;
        const url = href ? ` <${href}>` : '';
        out.push(
          wrap(
            `${labels.oneMoreThing}: ${t(item.title, item.slot)}${sentenceEnd(item.title)} ${t(item.body, item.slot)}${url}`
          )
        );
        break;
      }
      case 'signoff': {
        const s = n.signoff;
        const lines: string[] = [];
        if (hasText(s.text)) lines.push(wrap(t(s.text, 'signoff')), '');
        lines.push(t(s.name, 'signoff'));
        if (hasText(s.role)) lines.push(t(s.role, 'signoff'));
        out.push(lines.join('\n'));
        break;
      }
    }
  }

  const f = n.footer;
  const footer = ['--'];
  if (hasText(f.missionLine)) footer.push(wrap(t(f.missionLine, 'footer')), '');
  if (hasText(f.whySubscribed)) footer.push(wrap(`Why are you getting this email? ${t(f.whySubscribed, 'footer')}`));
  footer.push('Unsubscribe: {{unsubscribeUrl}}', '', wrap(`${t(f.entity, 'footer')}, ${t(f.postalAddress, 'footer')}`));
  out.push(footer.join('\n'));
  return `${out.filter(hasText).join('\n\n')}\n`;
}
