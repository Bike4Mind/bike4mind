import { escapeHtml } from '@bike4mind/utils/escapeHtml';
import {
  BRIEF_LABELS,
  anchor,
  boxed,
  brand,
  briefValue,
  button,
  ctaNote,
  documentShell,
  extraItems,
  hasText,
  headline,
  heroRows,
  inline,
  inlineLogo,
  paragraph,
  poweredByBlock,
  poweredByRow,
  presentation,
  row,
  sectionLabel,
  sentenceEnd,
  type RenderContext,
} from './shared';

/** The brief layout's In brief block: a two-column grid of facts. */
function briefGrid(ctx: RenderContext): string {
  const t = ctx.theme;
  const cell = ([key, label]: (typeof BRIEF_LABELS)[number], col: number) =>
    `<td class="nl-stack nl-cell${col === 1 ? ' nl-cell-2' : ''}" width="50%" valign="top" style="width:50%;padding:14px ${col === 0 ? '18px' : '0'} 14px ${col === 1 ? '18px' : '0'};${col === 1 ? `border-left:1px solid ${t.rule};` : ''}">${paragraph(ctx, escapeHtml(label), { size: 11, line: 16, weight: 700, font: t.fontLabel, color: t.accent, margin: '0 0 6px', extra: 'letter-spacing:0.12em;text-transform:uppercase;' })}${paragraph(ctx, briefValue(ctx, key), { size: 16, line: 23, margin: '0' })}</td>`;
  const rows: string[] = [];
  for (let i = 0; i < BRIEF_LABELS.length; i += 2) {
    const border = i === 0 ? '' : `border-top:1px solid ${t.rule};`;
    rows.push(`<tr style="${border}">${cell(BRIEF_LABELS[i], 0)}${cell(BRIEF_LABELS[i + 1], 1)}</tr>`);
  }
  return presentation(rows.join(''));
}

/** brief: short, visual, the In brief block as the centrepiece. */
export function briefHtml(ctx: RenderContext): string {
  const t = ctx.theme;
  const n = ctx.issue;
  const labels = ctx.labels;
  const rows: string[] = [];

  rows.push(row(brand(ctx, { align: 'center' }), { padding: '22px 40px 20px', align: 'center' }));
  rows.push(heroRows(ctx, { placeholderHeight: 300, captionAlign: 'center' }));
  if (n.hero.image) rows.push(poweredByRow(ctx, { align: 'center' }));
  rows.push(
    row(headline(ctx, { size: 36, line: 42, align: 'center', className: 'nl-h1-big' }), {
      padding: '34px 40px 14px',
      align: 'center',
    })
  );
  if (hasText(n.subtitle))
    rows.push(
      row(
        paragraph(ctx, inline(ctx, n.subtitle, 'subtitle'), {
          size: 18,
          line: 26,
          color: t.muted,
          align: 'center',
          margin: '0 0 14px',
        }),
        {
          align: 'center',
        }
      )
    );
  if (!n.hero.image) {
    const credit = poweredByBlock(ctx, { align: 'center', margin: '0 0 16px' });
    if (credit) rows.push(row(credit, { align: 'center' }));
  }
  const intro = n.intro
    .map(p => paragraph(ctx, inline(ctx, p, 'intro'), { size: 17, line: 27, align: 'center', margin: '0 0 12px' }))
    .join('');
  rows.push(row(intro, { padding: '0 40px 10px', align: 'center' }));
  rows.push(
    row(
      boxed(ctx, `${sectionLabel(ctx, 'In brief', { align: 'center' })}${briefGrid(ctx)}`, {
        background: t.panel,
        border: `2px solid ${t.accent}`,
        padding: '22px 26px 10px',
      }),
      { padding: '18px 40px 0' }
    )
  );
  rows.push(row(`${button(ctx, { full: true, size: 18 })}${ctaNote(ctx, 'center')}`, { padding: '24px 40px 0' }));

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
        return `<tr><td width="18" valign="top" style="width:18px;padding:0 0 8px;font-family:${t.fontBody};font-size:16px;line-height:24px;color:${t.accent};font-weight:700;">&bull;</td><td valign="top" style="padding:0 0 8px;font-family:${t.fontBody};font-size:16px;line-height:24px;color:${t.ink};">${title}</td></tr>`;
      })
      .join('');
    rows.push(row(`${sectionLabel(ctx, labels.features)}${presentation(items)}`, { padding: '34px 40px 0' }));
  }

  const [first] = extraItems(n, labels);
  if (first) {
    const title = anchor(
      ctx,
      first.url,
      first.slot,
      inline(ctx, first.title, first.slot),
      `color:${t.link};font-weight:700;text-decoration:underline;`
    );
    const logo = hasText(first.logo) ? inlineLogo(ctx, first) : '';
    const line = `<strong>${escapeHtml(labels.oneMoreThing)}:</strong> ${logo}${title}${sentenceEnd(first.title)} ${inline(ctx, first.body, first.slot)}`;
    rows.push(
      row(
        `<div style="border-top:1px solid ${t.rule};padding-top:20px;">${paragraph(ctx, line, { size: 15, line: 23, margin: '0' })}</div>`,
        {
          padding: '26px 40px 0',
        }
      )
    );
  }

  const s = n.signoff;
  const by = [inline(ctx, s.name, 'signoff'), hasText(s.role) ? inline(ctx, s.role, 'signoff') : '']
    .filter(Boolean)
    .join(', ');
  const signText = hasText(s.text)
    ? paragraph(ctx, inline(ctx, s.text, 'signoff'), { size: 15, line: 23, margin: '0 0 6px' })
    : '';
  rows.push(
    row(`${signText}${paragraph(ctx, by, { size: 14, line: 20, color: t.muted, weight: 700, margin: '0' })}`, {
      padding: '26px 40px 36px',
    })
  );
  return documentShell(ctx, { width: 600, rows });
}
