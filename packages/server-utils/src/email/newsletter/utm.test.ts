import { describe, it, expect } from 'vitest';
import { addUtm, displayUrl, shortLinkText, slugifyCampaign } from './utm';

describe('addUtm', () => {
  it('tags an http(s) link with source, medium, campaign and the slot', () => {
    const params = new URL(addUtm('https://example.com/a', { campaign: 'Bike4Mind A 2026-12', content: 'cta' }))
      .searchParams;
    expect(params.get('utm_source')).toBe('newsletter');
    expect(params.get('utm_medium')).toBe('email');
    expect(params.get('utm_campaign')).toBe('bike4mind-a-2026-12');
    expect(params.get('utm_content')).toBe('cta');
  });

  it('leaves template tokens, mailto and unparseable values alone', () => {
    const tag = (url: string) => addUtm(url, { campaign: 'c', content: 'cta' });
    expect(tag('{{unsubscribeUrl}}')).toBe('{{unsubscribeUrl}}');
    expect(tag('mailto:hello@example.com')).toBe('mailto:hello@example.com');
    expect(tag('not a url')).toBe('not a url');
    expect(tag('/relative/path')).toBe('/relative/path');
  });

  it('overwrites inherited source, medium and campaign but keeps utm_content, other params and the fragment', () => {
    const tagged = new URL(
      addUtm('https://x.example/?a=1&utm_source=email&utm_campaign=old&utm_content=take-a#f', {
        campaign: 'example-a-2026-12',
        content: 'cta',
      })
    );
    expect(tagged.searchParams.get('a')).toBe('1');
    expect(tagged.searchParams.get('utm_source')).toBe('newsletter');
    expect(tagged.searchParams.get('utm_medium')).toBe('email');
    expect(tagged.searchParams.get('utm_campaign')).toBe('example-a-2026-12');
    expect(tagged.searchParams.get('utm_content')).toBe('take-a');
    expect(tagged.hash).toBe('#f');
  });

  it('keeps template tokens in the path, query and fragment literal', () => {
    const out = addUtm('https://example.com/u/{{userFirstName}}?ref={{userEmail}}#{{ x }}', { content: 'cta' });
    expect(out).toContain('/u/{{userFirstName}}?ref={{userEmail}}&utm_source=newsletter');
    expect(out).toContain('utm_content=cta#{{ x }}');
    expect(out).not.toContain('%7B');
  });

  it('drops an inherited campaign when none is given', () => {
    expect(new URL(addUtm('https://example.com/?utm_campaign=old')).searchParams.has('utm_campaign')).toBe(false);
  });
});

describe('slugifyCampaign', () => {
  it.each([
    ["What's New - May 2026", 'what-s-new-may-2026'],
    ['  b4m-A 2026-12 ', 'b4m-a-2026-12'],
    ['---', ''],
    ['Example: Issue #1', 'example-issue-1'],
  ])('%j -> %j', (input, slug) => expect(slugifyCampaign(input)).toBe(slug));
});

describe('displayUrl and shortLinkText', () => {
  it('hides the scheme, utm params and a lone slash', () => {
    expect(displayUrl('https://example.com/?utm_source=x&a=1')).toBe('example.com?a=1');
    expect(displayUrl('https://example.com/')).toBe('example.com');
  });

  it('shows the host alone when the path is long', () => {
    expect(shortLinkText('https://example.com/blog/post/0000aaaa-1111-2222-3333-444455556666')).toBe('example.com');
    expect(shortLinkText('https://example.com/org/project')).toBe('example.com/org/project');
  });
});
