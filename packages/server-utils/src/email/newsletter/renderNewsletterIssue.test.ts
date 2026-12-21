import { describe, it, expect } from 'vitest';
import { NewsletterIssueSchema, type NewsletterIssue } from '@bike4mind/common';
import { renderNewsletterIssue, type NewsletterRenderOptions } from './renderNewsletterIssue';
import { SAMPLE_ASSET_URL_PREFIX as PREFIX, SAMPLE_HERO_IMAGE as HERO, SAMPLE_ISSUE } from './__fixtures__/sampleIssue';

const OPTS: NewsletterRenderOptions = { assetUrlPrefix: PREFIX, month: '2026-12' };

const SAMPLE: NewsletterIssue = NewsletterIssueSchema.parse(SAMPLE_ISSUE);
const LAYOUTS = ['dispatch', 'letter', 'brief'] as const;

const issue = (overrides: Partial<NewsletterIssue> = {}): NewsletterIssue => ({
  ...structuredClone(SAMPLE),
  ...overrides,
});
const render = (overrides: Partial<NewsletterIssue> = {}, opts: Partial<NewsletterRenderOptions> = {}) =>
  renderNewsletterIssue(issue(overrides), { ...OPTS, ...opts });
const hrefs = (html: string) => [...html.matchAll(/href="([^"]*)"/g)].map(m => m[1].replace(/&amp;/g, '&'));

function expectOrder(out: string, markers: string[]) {
  const at = markers.map(m => out.indexOf(m));
  markers.forEach((m, i) => expect(at[i], `missing: ${m}`).toBeGreaterThan(-1));
  for (let i = 1; i < at.length; i += 1)
    expect(at[i], `${markers[i - 1]} before ${markers[i]}`).toBeGreaterThan(at[i - 1]);
}

describe('renderNewsletterIssue', () => {
  it.each(LAYOUTS)('%s: campaign tokens, legal footer, and no hidden preheader div', layout => {
    const out = render({ layout });
    expect(hrefs(out.html)).toContain('{{unsubscribeUrl}}');
    expect(out.html).toContain('1 Example Street, Example City');
    expect(out.html).toContain('<title>Sample subject line</title>');
    expect(out.html).not.toMatch(/display:\s*none/);
    expect(out.html).not.toMatch(/unsubscribe_url|web_version_url|linear-gradient|radial-gradient/);
    expect(out.text).toContain('Unsubscribe: {{unsubscribeUrl}}');
    expect(out.text).toContain('https://example.com/start?utm_source=newsletter');
    expect(out.text.startsWith(out.preheader)).toBe(false);
    expect(out.subject).toBe('Sample subject line');
    expect(out.preheader).toBe(SAMPLE.preheader);
    expect(out.problems.filter(p => p.severity === 'error')).toEqual([]);
  });

  it('turns the offer-end slot into the send-time variable in html and text', () => {
    const out = render();
    expect(out.html).toContain('{{offerEndsAt}}');
    expect(out.text).toMatch(/^Offer ends: +\{\{offerEndsAt\}\}$/m);
    expect(out.html + out.text).not.toContain('[OFFER ENDS?]');
  });

  it('gives every image alt text and an explicit width, the masthead logo included', () => {
    const html = render({ hero: { ...SAMPLE.hero, image: HERO } }).html;
    const imgs = html.match(/<img [^>]*>/g) ?? [];
    expect(imgs.length).toBeGreaterThan(1);
    for (const img of imgs) {
      expect(img).toMatch(/ alt="[^"]+"/);
      expect(img).toMatch(/ width="\d+"/);
    }
    expect(html).toContain(`src="${PREFIX}/newsletters/logos/bike4mind.png"`);
  });

  it('renders a labelled placeholder box, with a warning, when the hero image is null', () => {
    const out = render({ hero: { ...SAMPLE.hero, image: null } });
    expect(out.html).toContain('Image placeholder');
    expect(out.html).toContain('Hero art wanted');
    expect(out.problems).toContainEqual(expect.objectContaining({ severity: 'warning', code: 'hero_placeholder' }));
  });

  it('frames portrait art at 280 px, keeps landscape full width, and honours hero.maxWidth', () => {
    const hero = (extra = {}) => ({ hero: { ...SAMPLE.hero, image: HERO, ...extra } });
    const portrait = render(hero(), { images: { [HERO]: { width: 1206, height: 2622 } } }).html;
    expect(portrait).toContain(`<img src="${HERO}" width="280" height="609"`);
    const landscape = render(hero(), { images: { [HERO]: { width: 1440, height: 900 } } }).html;
    expect(landscape).toContain(`<img class="nl-img" src="${HERO}" width="600" height="375"`);
    const capped = render(hero({ maxWidth: 360 }), { images: { [HERO]: { width: 1440, height: 900 } } }).html;
    expect(capped).toContain(`src="${HERO}" width="360"`);
  });

  it('escapes HTML in copy and applies only the markdown subset', () => {
    const out = render({
      title: '<img src=x onerror=alert(1)> Title',
      intro: ['Hi {{userFirstName}}, <script>alert(1)</script> **bold** *em* $& [bad](javascript:alert(1))'],
    });
    expect(out.html).not.toContain('<img src=x');
    expect(out.html).toContain('&lt;img src=x onerror=alert(1)&gt; Title');
    expect(out.html).not.toContain('<script>');
    expect(out.html).toContain('<strong>bold</strong> <em>em</em> $&amp;');
    expect(out.html).toContain('Hi {{userFirstName}},');
    expect(out.html).not.toContain('href="javascript:');
    expect(out.text).toContain('Hi {{userFirstName}}, <script>alert(1)</script> bold em $& bad');
  });

  it('numbers anchor steps in dispatch and drops them, with a note, in brief', () => {
    expect(render().html).toContain('Sample step: start here');
    expect(render().html).not.toContain('1. Sample step');
    const brief = render({ layout: 'brief' });
    expect(brief.html).not.toContain('Sample step: start here');
    expect(brief.problems).toContainEqual(expect.objectContaining({ code: 'layout_drops', where: 'anchorSteps' }));
  });

  it('leaves out optional sections that are absent, in every layout', () => {
    const { id, product, take, layout, subject, title, cta, footer } = SAMPLE;
    for (const l of LAYOUTS) {
      const out = renderNewsletterIssue({ id, product, take, layout: l ?? layout, subject, title, cta, footer }, OPTS);
      for (const label of [
        'Also new',
        'From the workshop',
        'Elsewhere in AI',
        'The long read',
        'Before you go',
        'One more thing',
      ])
        expect(out.html + out.text).not.toContain(label);
      expect(out.html).toContain('Not stated');
      expect(hrefs(out.html)).toContain('{{unsubscribeUrl}}');
    }
  });

  it('sets an unknown logo key as text with a warning', () => {
    const out = render({
      siblings: [{ name: 'Sibling one', blurb: 'b', url: 'https://one.example.com/', logo: 'no-such-logo' }],
    });
    expect(out.html).toContain('Sibling one');
    expect(out.html).not.toContain('no-such-logo.png');
    expect(out.problems).toContainEqual(
      expect.objectContaining({ severity: 'warning', code: 'unknown_logo', where: 'no-such-logo' })
    );
  });
});

describe('UTM tagging', () => {
  it('tags every http(s) link with the campaign and the slot as utm_content', () => {
    const links = hrefs(
      render({ poweredBy: { name: 'Example Voice', url: 'https://voice.example.com/' } }).html
    ).filter(h => h.startsWith('http'));
    expect(links.length).toBeGreaterThan(5);
    for (const link of links) {
      const params = new URL(link).searchParams;
      expect(params.get('utm_source')).toBe('newsletter');
      expect(params.get('utm_medium')).toBe('email');
      expect(params.get('utm_campaign')).toBe('acme-a-2026-12');
      expect(params.get('utm_content')).toBeTruthy();
    }
    expect(links.map(l => new URL(l).searchParams.get('utm_content'))).toEqual(
      expect.arrayContaining([
        'cta',
        'in-brief',
        'feature-1',
        'sibling-2',
        'industry-1',
        'longform',
        'fof-pick',
        'intro',
        'powered-by',
      ])
    );
  });

  it('takes a campaign override', () => {
    const cta = hrefs(render({}, { campaign: 'spring-launch' }).html).find(h =>
      h.startsWith('https://example.com/start')
    );
    expect(new URL(cta!).searchParams.get('utm_campaign')).toBe('spring-launch');
  });
});

describe('text part', () => {
  it.each(LAYOUTS)('%s: opens with the title, then the In brief block', layout => {
    const lines = render({ layout }).text.split('\n');
    expect(lines.slice(0, 4)).toEqual(['Sample title', '='.repeat('Sample title'.length), '', 'IN BRIEF']);
    expect(lines[4]).toMatch(/^What's new: +Sample: the new thing$/);
  });

  it('wraps at 72 columns except for unbreakable URLs and numbers the steps', () => {
    const text = render({ intro: ['word '.repeat(60)] }).text;
    for (const line of text.split('\n'))
      if (!/https?:\/\/|\{\{/.test(line)) expect(line.length).toBeLessThanOrEqual(72);
    expect(text).toMatch(/^1\. Sample step: start here$/m);
  });

  it('puts the credit line under the title when the hero follows the first paragraph', () => {
    const out = render({ hero: { ...SAMPLE.hero, image: HERO, position: 'after-first-paragraph' } });
    const lines = out.text.split('\n');
    expect(lines[3]).toMatch(/^Voice by Example Voice \(https:\/\/voice\.example\.com\/\?utm_source=newsletter/);
    expect(out.text.match(/Voice by/g)).toHaveLength(1);
    expectOrder(out.html, [
      'alt="Bike4Mind"',
      'Voice by',
      '<h1',
      'Sample subtitle',
      'Sample paragraph one',
      `src="${HERO}"`,
      'Sample caption',
      'Sample paragraph two',
    ]);
    expect(out.html.match(/Voice by/g)).toHaveLength(1);
  });

  it('keeps the brief hero on top whatever hero.position says, with a note', () => {
    const top = render({ layout: 'brief', hero: { ...SAMPLE.hero, image: HERO, position: 'top' } });
    const late = render({ layout: 'brief', hero: { ...SAMPLE.hero, image: HERO, position: 'after-first-paragraph' } });
    expect(late.html).toBe(top.html);
    expect(late.text).toBe(top.text);
    expect(late.problems).toContainEqual(expect.objectContaining({ code: 'layout_drops', where: 'hero.position' }));
  });
});

describe('readiness problems', () => {
  it('lists a relative hero image and an unfilled slot as errors, ahead of the warnings', () => {
    const out = render({
      subject: 'A subject line that runs well past the sixty characters most inboxes show',
      hero: { ...SAMPLE.hero, image: 'hero.png' },
      intro: ['Hello [NAME: reader]'],
    });
    const errors = out.problems.filter(p => p.severity === 'error').map(p => `${p.code}:${p.where}`);
    expect(errors).toEqual(expect.arrayContaining(['relative_image:html', 'unfilled_slot:html', 'unfilled_slot:text']));
    const severities = out.problems.map(p => p.severity);
    expect(severities).toContain('warning');
    expect(severities).toEqual([...severities].sort());
  });

  it('warns on the offer-end variable unless the caller says the job fills it', () => {
    const offerEnds = (out: { problems: Array<{ message: string }> }) =>
      out.problems.filter(p => p.message.includes('{{offerEndsAt}}'));
    expect(offerEnds(render())).toEqual([
      expect.objectContaining({ severity: 'warning', code: 'conditional_token', where: 'html' }),
      expect.objectContaining({ severity: 'warning', code: 'conditional_token', where: 'text' }),
    ]);
    const known = ['unsubscribeUrl', 'userFirstName', 'offerEndsAt'];
    expect(offerEnds(render({}, { knownVariables: known }))).toEqual([]);
  });

  it('reports an image src it leaves out instead of calling the hero a placeholder', () => {
    const out = render({ hero: { ...SAMPLE.hero, image: 'javascript:alert(1)' } });
    expect(out.html).not.toContain('javascript:');
    expect(out.problems.filter(p => p.code === 'relative_image')).toEqual([
      expect.objectContaining({
        severity: 'error',
        where: 'hero.image',
        message: expect.stringContaining('javascript:alert(1)'),
      }),
    ]);
    expect(out.problems.some(p => p.code === 'hero_placeholder')).toBe(false);
  });

  it('drops an unsafe CTA link from both parts and reports it as an error', () => {
    const out = render({ cta: { ...SAMPLE.cta, url: 'javascript:alert(1)' } });
    expect(out.html).not.toContain('javascript:');
    expect(out.text).not.toContain('javascript:');
    expect(out.html).toContain('Sample button label');
    expect(out.problems.filter(p => p.code === 'relative_link')).toEqual([
      expect.objectContaining({
        severity: 'error',
        where: 'cta',
        message: expect.stringContaining('javascript:alert(1)'),
      }),
    ]);
  });

  it('reports every relative link the renderer drops, in fields and in copy', () => {
    const out = render({
      features: [{ title: 'Feature one', body: 'Feature body.', url: '/pricing' }],
      intro: ['See [the docs](/docs) for more'],
    });
    const dropped = out.problems.filter(p => p.code === 'relative_link');
    expect(dropped.map(p => p.severity)).toEqual(['error', 'error']);
    expect(dropped.some(p => p.message.includes('"/pricing"'))).toBe(true);
    expect(dropped.some(p => p.message.includes('"/docs"'))).toBe(true);
    expect(hrefs(out.html)).not.toContain('/pricing');
    expect(out.text).not.toContain('/pricing');
    expect(out.text).not.toContain('/docs');
  });

  it('checks the preheader for unfilled slots and unknown tokens', () => {
    const out = render({ preheader: 'Out this week [TBD] for {{first_name}} and everyone else' });
    const errors = out.problems.filter(p => p.severity === 'error').map(p => `${p.code}:${p.where}`);
    expect(errors).toEqual(expect.arrayContaining(['unfilled_slot:preheader', 'unknown_token:preheader']));
  });
});
