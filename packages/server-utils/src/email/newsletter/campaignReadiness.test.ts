import { describe, it, expect } from 'vitest';
import { NEWSLETTER_SIZE_WARN_BYTES, campaignReadiness } from './campaignReadiness';

const PREFIX = 'https://cdn.example.com/email-assets';
const IMG = `${PREFIX}/newsletters/2026-12/a.png`;
const CLEAN = {
  subject: 'Sample subject',
  preheader: 'Sample preview text',
  html: `<html><body><img src="${IMG}" alt="a"><a href="https://example.com/?a=1&amp;b=2">x</a><a href="mailto:hi@example.com">m</a><a href="{{unsubscribeUrl}}">Unsubscribe</a></body></html>`,
  text: 'Body\nUnsubscribe: {{unsubscribeUrl}}\n',
};
const check = (over: Partial<typeof CLEAN> = {}, prefix = PREFIX) =>
  campaignReadiness({ ...CLEAN, ...over }, { assetUrlPrefix: prefix });
const codes = (over: Partial<typeof CLEAN> = {}) => check(over).map(p => `${p.severity}:${p.code}:${p.where}`);

describe('campaignReadiness', () => {
  it('passes a clean campaign, with or without a trailing slash on the prefix', () => {
    expect(check()).toEqual([]);
    expect(check({}, `${PREFIX}/`)).toEqual([]);
  });

  it('flags unfilled slots in subject, html and text', () => {
    expect(codes({ subject: 'Hi [TBD]' })).toEqual(['error:unfilled_slot:subject']);
    expect(codes({ html: `${CLEAN.html}[POSTAL ADDRESS: owner to supply]` })).toEqual(['error:unfilled_slot:html']);
    expect(codes({ text: `${CLEAN.text}[NAME: x]` })).toEqual(['error:unfilled_slot:text']);
    // Lower-case brackets (CSS selectors, conditional comments, links) are not slots.
    expect(codes({ html: `${CLEAN.html}<!--[if mso]-->a[x-apple-data-detectors] [link](x)` })).toEqual([]);
  });

  it('flags tokens the campaign send does not fill, spaced ones included', () => {
    expect(codes({ text: `${CLEAN.text}{{first_name}}` })).toEqual(['error:unknown_token:text']);
    expect(codes({ subject: 'Hi {{ userFirstName }}' })).toEqual(['error:unknown_token:subject']);
    expect(
      campaignReadiness(
        { ...CLEAN, text: `${CLEAN.text}{{custom}}` },
        { assetUrlPrefix: PREFIX, knownVariables: ['unsubscribeUrl', 'offerEndsAt', 'custom'] }
      )
    ).toEqual([]);
  });

  it('warns on {{offerEndsAt}} unless the caller says the sending job fills it', () => {
    const html = `${CLEAN.html}Ends {{offerEndsAt}}`;
    expect(codes({ html })).toEqual(['warning:conditional_token:html']);
    expect(
      campaignReadiness(
        { ...CLEAN, html },
        { assetUrlPrefix: PREFIX, knownVariables: ['unsubscribeUrl', 'offerEndsAt'] }
      )
    ).toEqual([]);
  });

  it('flags unfilled slots and unknown tokens in the preheader', () => {
    expect(codes({ preheader: 'Out now [TBD]' })).toEqual(['error:unfilled_slot:preheader']);
    expect(codes({ preheader: 'Hi {{first_name}}' })).toEqual(['error:unknown_token:preheader']);
    expect(codes({ preheader: '' })).toEqual([]);
  });

  it('flags relative links and relative, insecure or off-CDN images', () => {
    expect(codes({ html: `${CLEAN.html}<a href="/pricing">p</a>` })).toEqual(['error:relative_link:html']);
    expect(codes({ html: `${CLEAN.html}<img src="hero.png">` })).toEqual(['error:relative_image:html']);
    expect(codes({ html: `${CLEAN.html}<img src='http://cdn.example.com/email-assets/a.png'>` })).toEqual([
      'error:insecure_image:html',
    ]);
    expect(codes({ html: `${CLEAN.html}<img src="https://elsewhere.example.com/a.png">` })).toEqual([
      'error:off_cdn_image:html',
    ]);
    expect(codes({ html: `${CLEAN.html}<img src="${PREFIX}-other/a.png">` })).toEqual(['error:off_cdn_image:html']);
    expect(codes({ html: `${CLEAN.html}<td background="bg.png"></td>` })).toEqual(['error:relative_image:html']);
    expect(codes({ html: `${CLEAN.html}<img srcset="${IMG} 1x, b.png 2x">` })).toEqual(['error:relative_image:html']);
  });

  it('requires {{unsubscribeUrl}} in both parts', () => {
    expect(codes({ html: CLEAN.html.replace('{{unsubscribeUrl}}', 'https://example.com/u') })).toEqual([
      'error:missing_unsubscribe:html',
    ]);
    expect(codes({ text: 'Body' })).toEqual(['error:missing_unsubscribe:text']);
  });

  it('flags an empty subject', () => {
    expect(codes({ subject: '   ' })).toEqual(['error:empty_subject:subject']);
  });

  it('warns past 100 KiB of html, not at exactly 100 KiB', () => {
    const pad = (n: number) => `${CLEAN.html}${'x'.repeat(n - Buffer.byteLength(CLEAN.html))}`;
    expect(codes({ html: pad(NEWSLETTER_SIZE_WARN_BYTES) })).toEqual([]);
    expect(codes({ html: pad(NEWSLETTER_SIZE_WARN_BYTES + 1) })).toEqual(['warning:size:html']);
  });

  it('warns when the first name is used', () => {
    expect(codes({ html: `${CLEAN.html}Hi {{userFirstName}}` })).toEqual(['warning:first_name:html']);
  });

  it('stays fast on long runs of brackets, braces and capitals', () => {
    const nasty = `${'[A'.repeat(20000)}${'{{'.repeat(20000)}[${'A'.repeat(50000)}:${'x'.repeat(50000)}`;
    const start = Date.now();
    check({ html: `${CLEAN.html}${nasty}`, text: `${CLEAN.text}${nasty}` });
    expect(Date.now() - start).toBeLessThan(1000);
  });
});
