import { escapeHtml } from '@bike4mind/utils/escapeHtml';
import {
  PORTRAIT_MAX,
  anchor,
  brand,
  briefRows,
  button,
  captionLine,
  ctaNote,
  documentShell,
  extraItems,
  hasText,
  headline,
  heroAfterIntro,
  inline,
  inlineLogo,
  inlineTable,
  monthLabel,
  paragraph,
  picture,
  placeholderBox,
  poweredByBlock,
  row,
  sectionLabel,
  sentenceEnd,
  signoffHtml,
  unnumbered,
  type RenderContext,
} from './shared';

const MEASURE = 464;

/** letter: a personal note, narrow measure, minimal chrome. */
export function letterHtml(ctx: RenderContext): string {
  const t = ctx.theme;
  const n = ctx.issue;
  const labels = ctx.labels;
  const body = { size: 18, line: 30, font: t.fontLetter, margin: '0 0 20px' };
  const rows: string[] = [];
  const month = monthLabel(ctx.month);

  const dateCell = month
    ? `<td valign="middle" style="padding:0 0 0 10px;font-family:${t.fontBody};font-size:13px;line-height:20px;color:${t.muted};white-space:nowrap;">&middot;&nbsp;&nbsp;${escapeHtml(month)}</td>`
    : '';
  rows.push(
    row(inlineTable(`<td valign="middle">${brand(ctx, { size: Math.min(t.wordmark.size, 16) })}</td>${dateCell}`), {
      padding: '40px 48px 0',
    })
  );
  const subtitle = hasText(n.subtitle)
    ? paragraph(ctx, inline(ctx, n.subtitle, 'subtitle'), {
        size: 18,
        line: 27,
        color: t.muted,
        font: t.fontLetter,
        margin: '10px 0 0',
        extra: 'font-style:italic;',
      })
    : '';
  // The letter always sets its hero after the first paragraph; `after-first-paragraph` also moves the credit above the title.
  const late = heroAfterIntro(n);
  const creditAbove = late ? poweredByBlock(ctx, { margin: '0 0 12px' }) : '';
  const credit = late || n.hero.image ? '' : poweredByBlock(ctx);
  rows.push(
    row(`${creditAbove}${headline(ctx, { size: 28, line: 35 })}${subtitle}${credit}`, {
      padding: creditAbove ? '26px 48px 6px' : '30px 48px 6px',
    })
  );

  const story: string[] = [];
  n.intro.forEach((p, i) => {
    story.push(paragraph(ctx, inline(ctx, p, 'intro'), body));
    if (i !== 0) return;
    const pic = n.hero.image
      ? picture(ctx, {
          src: n.hero.image,
          alt: n.hero.alt,
          full: MEASURE,
          portraitMax: PORTRAIT_MAX.hero,
          maxWidth: n.hero.maxWidth,
          radius: 4,
          href: n.hero.videoUrl,
          slot: 'hero-video',
        })
      : { html: placeholderBox(ctx, n.hero.placeholder, { height: 200 }), narrow: false };
    const align = pic.narrow ? 'center' : 'left';
    const caption = captionLine(ctx, { padded: false, align });
    const heroCredit =
      n.hero.image && !late ? poweredByBlock(ctx, { align, margin: caption ? '8px 0 0' : '12px 0 0' }) : '';
    story.push(
      `<div style="margin:8px 0 28px;">${pic.html}${caption ? `<div style="height:10px;line-height:10px;font-size:0;">&nbsp;</div>${caption}` : ''}${heroCredit}</div>`
    );
  });
  n.anchorSteps.forEach((step, i) => {
    const slot = `step-${i + 1}`;
    const art = step.image
      ? `${picture(ctx, { src: step.image, alt: step.alt, full: MEASURE, portraitMax: PORTRAIT_MAX.inline, radius: 4 }).html}<div style="height:10px;line-height:10px;font-size:0;">&nbsp;</div>`
      : '';
    const caption = paragraph(
      ctx,
      `<strong style="color:${t.ink};">${i + 1}. ${inline(ctx, unnumbered(step.title), slot)}</strong> ${inline(ctx, step.body, slot)}`,
      { size: 15, line: 23, color: t.muted, margin: '0' }
    );
    story.push(`<div style="margin:4px 0 26px;">${art}${caption}</div>`);
  });
  rows.push(row(story.join(''), { padding: '18px 48px 0' }));
  rows.push(row(`${button(ctx)}${ctaNote(ctx)}`, { padding: '6px 48px 0' }));

  if (n.features.length) {
    const items = n.features
      .map((f, i) => {
        const slot = `feature-${i + 1}`;
        const title = anchor(
          ctx,
          f.url,
          slot,
          inline(ctx, f.title, slot, { color: t.ink }),
          `color:${t.ink};text-decoration:underline;`
        );
        const text = paragraph(ctx, `<strong>${title}${sentenceEnd(f.title)}</strong> ${inline(ctx, f.body, slot)}`, {
          size: 16,
          line: 26,
          margin: '0 0 12px',
        });
        if (!f.image) return text;
        // Kept even in a letter: feature copy often points at its picture ("top row, bottom right").
        const pic = picture(ctx, {
          src: f.image,
          alt: f.alt || f.title,
          full: MEASURE,
          portraitMax: PORTRAIT_MAX.inline,
          radius: 4,
          href: f.url,
          slot,
        });
        return `<div style="margin:4px 0 10px;">${pic.html}</div>${text}`;
      })
      .join('');
    rows.push(row(`${sectionLabel(ctx, labels.features, { color: t.muted })}${items}`, { padding: '36px 48px 0' }));
  }

  rows.push(row(signoffHtml(ctx, { size: 18, line: 28, font: t.fontLetter }), { padding: '30px 48px 0' }));
  rows.push(
    row(
      `<div style="border-top:1px solid ${t.rule};padding-top:22px;">${sectionLabel(ctx, 'In brief', { color: t.muted })}${briefRows(ctx, { size: 14, line: 21, labelWidth: 124 })}</div>`,
      { padding: '36px 48px 0' }
    )
  );

  const extras = extraItems(n, labels);
  if (extras.length) {
    const items = extras
      .map(item => {
        const meta = hasText(item.meta)
          ? ` <span style="color:${t.muted};">(${inline(ctx, item.meta, item.slot)})</span>`
          : '';
        const title = anchor(
          ctx,
          item.url,
          item.slot,
          inline(ctx, item.title, item.slot, { color: t.ink }),
          `color:${t.ink};font-weight:700;text-decoration:underline;`
        );
        const label = `<span style="font-family:${t.fontLabel};font-size:11px;line-height:16px;letter-spacing:0.1em;text-transform:uppercase;color:${t.muted};">${escapeHtml(item.label ?? '')}</span><br>`;
        const logo = hasText(item.logo) ? inlineLogo(ctx, item) : '';
        return paragraph(ctx, `${label}${logo}<strong>${title}</strong>${meta}: ${inline(ctx, item.body, item.slot)}`, {
          size: 15,
          line: 23,
          margin: '0 0 16px',
        });
      })
      .join('');
    rows.push(
      row(
        `<div style="border-top:1px solid ${t.rule};padding-top:22px;">${sectionLabel(ctx, labels.moreFromUs, { color: t.muted })}${items}</div>`,
        {
          padding: '22px 48px 0',
        }
      )
    );
  }
  rows.push(`<tr><td height="36" style="height:36px;line-height:36px;font-size:0;">&nbsp;</td></tr>`);
  return documentShell(ctx, { width: 560, rows });
}
