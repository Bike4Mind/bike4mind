import { escapeHtml } from '@bike4mind/utils/escapeHtml';
import { LOGO_HEIGHT } from '../logos';
import { shortLinkText } from '../utm';
import {
  MONO,
  PORTRAIT_MAX,
  anchor,
  boxed,
  brand,
  briefRows,
  button,
  ctaNote,
  documentShell,
  hasText,
  headline,
  heroAfterIntro,
  heroRows,
  inline,
  inlineLogo,
  inlineTable,
  logoAlt,
  logoImg,
  moreLink,
  monthLabel,
  newsWithLogo,
  paragraph,
  picture,
  poweredByBlock,
  poweredByRow,
  presentation,
  px,
  row,
  sectionLabel,
  signoffHtml,
  stepBadge,
  unnumbered,
  type ListItem,
  type RenderContext,
} from './shared';

/** dispatch: the classic product newsletter. */
export function dispatchHtml(ctx: RenderContext): string {
  const t = ctx.theme;
  const n = ctx.issue;
  const labels = ctx.labels;
  const rows: string[] = [];

  rows.push(
    `<tr><td height="4" bgcolor="${t.accent}" style="height:4px;line-height:4px;font-size:0;background-color:${t.accent};">&nbsp;</td></tr>`,
    row(
      presentation(
        `<tr><td valign="middle">${brand(ctx)}</td><td align="right" valign="middle" style="font-family:${t.fontLabel};font-size:12px;line-height:16px;letter-spacing:0.08em;text-transform:uppercase;color:${t.muted};">${escapeHtml(monthLabel(ctx.month))}</td></tr>`
      ),
      { padding: '22px 40px 22px' }
    )
  );
  const late = heroAfterIntro(n);
  if (!late) {
    rows.push(heroRows(ctx));
    if (n.hero.image) rows.push(poweredByRow(ctx));
  }
  const subtitle = hasText(n.subtitle)
    ? paragraph(ctx, inline(ctx, n.subtitle, 'subtitle'), { size: 19, line: 28, color: t.muted, margin: '12px 0 0' })
    : '';
  const creditAbove = late ? poweredByBlock(ctx, { margin: '0 0 14px' }) : '';
  const credit = late || n.hero.image ? '' : poweredByBlock(ctx);
  rows.push(
    row(`${creditAbove}${headline(ctx, { size: 32, line: 39 })}${subtitle}${credit}`, {
      padding: creditAbove ? '28px 40px 0' : '34px 40px 0',
    })
  );
  const intro = n.intro.map(p => paragraph(ctx, inline(ctx, p, 'intro')));
  if (late) {
    rows.push(row(intro[0] ?? '', { padding: '24px 40px 8px' }), heroRows(ctx));
    rows.push(row(intro.slice(1).join(''), { padding: '24px 40px 0' }));
  } else rows.push(row(intro.join(''), { padding: '24px 40px 0' }));

  n.anchorSteps.forEach((step, i) => {
    const slot = `step-${i + 1}`;
    const title = paragraph(ctx, inline(ctx, unnumbered(step.title), slot, { color: t.ink }), {
      size: 19,
      line: 28,
      weight: 700,
      font: t.fontHead,
      margin: '0',
    });
    const head = presentation(`<tr>${stepBadge(ctx, i + 1)}<td valign="top">${title}</td></tr>`);
    const img = step.image
      ? `<div style="margin:14px 0 0;">${picture(ctx, { src: step.image, alt: step.alt, full: 520, portraitMax: PORTRAIT_MAX.inline, radius: t.cardRadius }).html}</div>`
      : '';
    const body = paragraph(ctx, inline(ctx, step.body, slot), { margin: '14px 0 0' });
    rows.push(row(`${head}${img}${body}`, { padding: i === 0 ? '14px 40px 0' : '30px 40px 0' }));
  });

  rows.push(row(`${button(ctx)}${ctaNote(ctx)}`, { padding: n.anchorSteps.length ? '30px 40px 0' : '12px 40px 0' }));
  rows.push(
    row(boxed(ctx, `${sectionLabel(ctx, 'In brief')}${briefRows(ctx)}`, { padding: '20px 24px 12px' }), {
      padding: '36px 40px 0',
    })
  );

  if (n.features.length) {
    const cards = n.features
      .map((f, i) => {
        const slot = `feature-${i + 1}`;
        const img = f.image
          ? `<tr><td style="padding:0;">${picture(ctx, { src: f.image, alt: f.alt || f.title, full: 518, portraitMax: PORTRAIT_MAX.inline, href: f.url, slot }).html}</td></tr>`
          : '';
        const more = hasText(f.url)
          ? paragraph(ctx, moreLink(ctx, f.url, slot, labels.readMore), { size: 14, line: 20, margin: '14px 0 0' })
          : '';
        const title = paragraph(ctx, inline(ctx, f.title, slot, { color: t.ink }), {
          size: 19,
          line: 26,
          weight: 700,
          font: t.fontHead,
          margin: '0 0 8px',
        });
        const body = `<tr><td class="nl-inset" style="padding:22px 24px 24px;">${title}${paragraph(ctx, inline(ctx, f.body, slot), { size: 15, line: 24, margin: '0' })}${more}</td></tr>`;
        const card = presentation(`${img}${body}`, {
          extra: `border-collapse:separate;border:1px solid ${t.rule};border-radius:${px(t.cardRadius)};background-color:${t.paper};overflow:hidden;`,
        });
        return `<div style="margin:0 0 16px;">${card}</div>`;
      })
      .join('');
    rows.push(row(`${sectionLabel(ctx, labels.features)}${cards}`, { padding: '40px 40px 0' }));
  }

  if (n.siblings.length) {
    const share = Math.floor(100 / n.siblings.length);
    const cells = n.siblings
      .map((s, i) => {
        const slot = `sibling-${i + 1}`;
        const last = i === n.siblings.length - 1;
        const name = anchor(
          ctx,
          s.url,
          slot,
          inline(ctx, s.name, slot, { color: t.ink }),
          `color:${t.ink};text-decoration:none;`
        );
        const visit = hasText(s.url)
          ? paragraph(ctx, moreLink(ctx, s.url, slot, shortLinkText(s.url)), { size: 13, line: 19, margin: '0' })
          : '';
        const nameStyle = { size: 16, line: 22, weight: 700, font: t.fontHead };
        const logo = ctx.logo(s.logo);
        // The mark sits left of the name on one line, in a table so it holds in Outlook.
        const head = logo
          ? `<div style="margin:0 0 6px;">${inlineTable(
              `<td valign="middle" style="padding:0 8px 0 0;line-height:0;">${anchor(
                ctx,
                s.url,
                slot,
                logoImg(logo, { height: LOGO_HEIGHT.sibling, alt: logoAlt(logo, s.logo, s.name) }),
                'display:inline-block;text-decoration:none;'
              )}</td><td valign="middle">${paragraph(ctx, name, { ...nameStyle, margin: '0' })}</td>`
            )}</div>`
          : paragraph(ctx, name, { ...nameStyle, margin: '0 0 6px' });
        return `<td class="nl-stack nl-col" width="${share}%" valign="top" style="width:${share}%;padding:0 ${last ? 0 : 20}px 0 0;">${head}${paragraph(ctx, inline(ctx, s.blurb, slot), { size: 14, line: 21, color: t.muted, margin: '0 0 8px' })}${visit}</td>`;
      })
      .join('');
    rows.push(
      row(`${sectionLabel(ctx, labels.siblings)}${presentation(`<tr>${cells}</tr>`)}`, { padding: '28px 40px 0' })
    );
  }

  if (n.industry.length) {
    const items = n.industry
      .map((item, i) => {
        const slot = `industry-${i + 1}`;
        const border = i === 0 ? '' : `border-top:1px solid ${t.rule};`;
        const head = anchor(
          ctx,
          item.url,
          slot,
          inline(ctx, item.headline, slot, { color: t.ink }),
          `color:${t.ink};text-decoration:underline;`
        );
        const text = `${paragraph(ctx, head, { size: 17, line: 24, weight: 700, font: t.fontHead, margin: '0 0 6px' })}${paragraph(ctx, inline(ctx, item.body, slot), { size: 15, line: 24, margin: '0 0 6px' })}${paragraph(ctx, inline(ctx, item.source, slot), { size: 12, line: 18, color: t.muted, margin: '0', extra: 'letter-spacing:0.04em;' })}`;
        return `<tr><td style="padding:${i === 0 ? '0' : '18px'} 0 18px;${border}">${newsWithLogo(ctx, item, slot, text)}</td></tr>`;
      })
      .join('');
    rows.push(row(`${sectionLabel(ctx, labels.industry)}${presentation(items)}`, { padding: '36px 40px 0' }));
  }

  const pairs: ListItem[] = [];
  if (n.longform)
    pairs.push({
      label: labels.longform,
      title: n.longform.title,
      body: n.longform.blurb,
      url: n.longform.url,
      logo: n.longform.logo,
      slot: 'longform',
    });
  if (n.fofPick)
    pairs.push({
      label: labels.fofPick,
      title: n.fofPick.name,
      body: n.fofPick.blurb,
      url: n.fofPick.url,
      meta: n.fofPick.licence,
      logo: n.fofPick.logo,
      logoAlt: n.fofPick.name,
      slot: 'fof-pick',
    });
  pairs.forEach(item => {
    const meta = hasText(item.meta)
      ? ` <span style="display:inline-block;padding:1px 7px;border:1px solid ${t.frame};border-radius:3px;font-family:${MONO};font-size:11px;line-height:16px;font-weight:400;letter-spacing:0.04em;color:${t.muted};vertical-align:2px;">${inline(ctx, item.meta, item.slot)}</span>`
      : '';
    const logo = hasText(item.logo) ? inlineLogo(ctx, item, LOGO_HEIGHT.pick) : '';
    const title = `${logo}${anchor(ctx, item.url, item.slot, inline(ctx, item.title, item.slot, { color: t.ink }), `color:${t.ink};text-decoration:none;`)}${meta}`;
    const visit = hasText(item.url)
      ? paragraph(ctx, moreLink(ctx, item.url, item.slot, shortLinkText(item.url)), { size: 13, line: 19, margin: '0' })
      : '';
    const inner = `${sectionLabel(ctx, item.label ?? '')}${paragraph(ctx, title, { size: 18, line: 25, weight: 700, font: t.fontHead, margin: '0 0 6px' })}${paragraph(ctx, inline(ctx, item.body, item.slot), { size: 15, line: 24, margin: '0 0 10px' })}${visit}`;
    rows.push(
      row(presentation(`<tr><td style="padding:0 0 0 18px;border-left:3px solid ${t.accent};">${inner}</td></tr>`), {
        padding: '34px 40px 0',
      })
    );
  });

  rows.push(row(signoffHtml(ctx), { padding: '40px 40px 44px' }));
  return documentShell(ctx, { width: 600, rows });
}
