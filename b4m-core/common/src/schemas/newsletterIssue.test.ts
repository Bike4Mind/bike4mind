import { describe, it, expect } from 'vitest';
import {
  NewsletterIssueSchema,
  NEWSLETTER_MAX_LIST_ITEMS,
  NEWSLETTER_MAX_SOURCES,
  newsletterCoverage,
} from './newsletterIssue';

const sample = () => ({
  id: 'sample-issue',
  product: 'bike4mind',
  take: 'a',
  takeName: 'Sample take',
  takeRationale: 'Placeholder rationale.',
  layout: 'dispatch',
  from: 'The Example Team',
  subject: 'A new thing to try this month',
  preheader: 'One feature, one offer, one link.',
  title: 'Meet the sample feature',
  subtitle: 'Placeholder subtitle',
  hero: {
    image: 'https://cdn.example.com/email-assets/newsletters/hero.png',
    alt: 'Screenshot of the sample feature',
    maxWidth: 560,
    position: 'top',
  },
  poweredBy: { label: 'Powered by', name: 'Example Model', logo: 'example', url: 'https://example.com/model' },
  intro: ['Hi {{userFirstName}}, here is **what changed** this month.', 'Read [the guide](https://example.com/guide).'],
  anchorSteps: [{ title: '1. Open it', body: 'Open the sample panel.' }],
  brief: {
    whatsNew: 'A sample feature.',
    whoFor: 'Everyone on a paid plan.',
    replaces: 'Copying things by hand.',
    offer: 'A month free.',
    link: 'https://example.com/offer',
    expires: '{{offerEndsAt}}',
  },
  cta: { label: 'Try it', url: 'https://example.com/try', note: 'No card needed.' },
  features: [{ title: 'Also new', body: 'A smaller thing.', url: 'https://example.com/also' }],
  siblings: [{ name: 'Example Tool', blurb: 'A sibling product.', url: 'https://example.com/tool' }],
  industry: [{ headline: 'Something happened', body: 'Short summary.', url: 'https://example.com/n', source: 'Ex' }],
  longform: { title: 'A long read', blurb: 'Worth the time.', url: 'https://example.com/read' },
  fofPick: { name: 'Example Lib', blurb: 'Open source.', url: 'https://example.com/lib', licence: 'MIT' },
  signoff: { text: 'Thanks for reading.', name: 'The Example Team', role: 'Product' },
  footer: {
    entity: 'Example Co.',
    postalAddress: '123 Example Street, Example City',
    whySubscribed: 'You signed up at example.com.',
    missionLine: 'Tools that respect your time.',
  },
  labels: { features: 'Also new' },
  editorNotes: ['Check the offer date.'],
  openQuestions: 'Is the hero final?',
});

const failPaths = (input: unknown) => {
  const result = NewsletterIssueSchema.safeParse(input);
  expect(result.success).toBe(false);
  return result.success ? [] : result.error.issues.map(issue => issue.path.join('.'));
};

describe('NewsletterIssueSchema', () => {
  it('parses a full sample and the minimal required set', () => {
    expect(NewsletterIssueSchema.safeParse(sample()).success).toBe(true);
    const { layout, subject, title, cta, footer } = sample();
    expect(NewsletterIssueSchema.safeParse({ layout, subject, title, cta, footer }).success).toBe(true);
  });

  it.each([
    ['layout', (i: Record<string, unknown>) => delete i.layout],
    ['subject', (i: Record<string, unknown>) => delete i.subject],
    ['title', (i: Record<string, unknown>) => delete i.title],
    ['cta', (i: Record<string, unknown>) => delete i.cta],
    ['cta.url', (i: { cta: Record<string, unknown> }) => delete i.cta.url],
    ['cta.label', (i: { cta: Record<string, unknown> }) => delete i.cta.label],
    ['footer', (i: Record<string, unknown>) => delete i.footer],
    ['footer.entity', (i: { footer: Record<string, unknown> }) => delete i.footer.entity],
    ['footer.postalAddress', (i: { footer: Record<string, unknown> }) => delete i.footer.postalAddress],
  ])('reports a missing %s at its path', (path, remove) => {
    const issue = sample();
    remove(issue as never);
    expect(failPaths(issue)).toContain(path);
  });

  it('rejects whitespace-only required strings', () => {
    expect(failPaths({ ...sample(), subject: '   ' })).toContain('subject');
    expect(failPaths({ ...sample(), cta: { label: 'Go', url: '' } })).toContain('cta.url');
  });

  it('rejects unknown keys at the top level and in nested objects', () => {
    expect(failPaths({ ...sample(), subjcet: 'typo' })).toEqual(['']);
    expect(failPaths({ ...sample(), hero: { imageUrl: 'https://example.com/a.png' } })).toEqual(['hero']);
  });

  it('rejects an unknown layout and a non-array list', () => {
    expect(failPaths({ ...sample(), layout: 'poster' })).toContain('layout');
    expect(failPaths({ ...sample(), features: { title: 'x' } })).toContain('features');
  });

  it('accepts empty lists and null optional sections', () => {
    const issue = { ...sample(), features: [], siblings: [], intro: [], poweredBy: null, longform: null };
    expect(NewsletterIssueSchema.safeParse(issue).success).toBe(true);
  });

  it('bounds list length, string length and hero width', () => {
    const many = Array.from({ length: NEWSLETTER_MAX_LIST_ITEMS + 1 }, () => ({ title: 't' }));
    expect(failPaths({ ...sample(), features: many })).toContain('features');
    expect(failPaths({ ...sample(), title: 'x'.repeat(301) })).toContain('title');
    expect(failPaths({ ...sample(), hero: { maxWidth: 0 } })).toContain('hero.maxWidth');
    expect(failPaths({ ...sample(), hero: { maxWidth: 2001 } })).toContain('hero.maxWidth');
  });

  it('accepts review-only notes as a string or a list', () => {
    expect(NewsletterIssueSchema.safeParse({ ...sample(), editorNotes: 'one note' }).success).toBe(true);
    expect(failPaths({ ...sample(), editorNotes: 3 })).toContain('editorNotes');
  });
});

describe('newsletter sources', () => {
  it.each([
    'github:example/app.js#12',
    'release:example/app@v4.2.0',
    'release:example/app@@scope/package@1.2.3',
    'whats-new:65a1b2c3d4e5f60718293a4b',
    'https://example.com/post?id=1#top',
    'http://example.com',
  ])('accepts %s and stores it as sent', source => {
    const parsed = NewsletterIssueSchema.parse({ ...sample(), sources: [source] });
    expect(parsed.sources).toEqual([source]);
  });

  it.each([
    'github:example#12',
    'github:example/app#0',
    'github:example/app',
    'github:example/app#12abc',
    'xgithub:example/app#12',
    'release:example/app',
    'release:example/app@v 1',
    'whats-new:',
    'whats-new:a b',
    'javascript:alert(1)',
    'ftp://example.com/a',
    'https://user:pw@example.com/a',
    'https://user@example.com/a',
    'https://',
    ' https://example.com',
    'https://example.com/a b',
    'example.com',
    '',
    `https://example.com/${'a'.repeat(2000)}`,
  ])('rejects %j', source => {
    expect(failPaths({ ...sample(), sources: [source] })).toEqual(['sources.0']);
  });

  it('is accepted on every item, and reported at the item it is wrong on', () => {
    const cite = (source: string) => {
      const issue = sample();
      const on = <T extends object>(item: T) => ({ ...item, sources: [source] });
      return {
        ...issue,
        anchorSteps: issue.anchorSteps.map(on),
        features: issue.features.map(on),
        siblings: issue.siblings.map(on),
        industry: issue.industry.map(on),
        longform: on(issue.longform),
        fofPick: on(issue.fofPick),
      };
    };
    expect(NewsletterIssueSchema.safeParse(cite('whats-new:a1')).success).toBe(true);
    expect(failPaths(cite('nope')).sort()).toEqual([
      'anchorSteps.0.sources.0',
      'features.0.sources.0',
      'fofPick.sources.0',
      'industry.0.sources.0',
      'longform.sources.0',
      'siblings.0.sources.0',
    ]);
  });

  it('caps the list', () => {
    const sources = Array.from({ length: NEWSLETTER_MAX_SOURCES + 1 }, (_, i) => `whats-new:${i}`);
    expect(failPaths({ ...sample(), sources })).toEqual(['sources']);
  });
});

describe('newsletterCoverage', () => {
  it('features the lead story and its steps, and nothing else', () => {
    const issue = NewsletterIssueSchema.parse({
      ...sample(),
      sources: ['whats-new:lead'],
      anchorSteps: [{ sources: ['whats-new:step'] }, {}],
      features: [{ sources: ['whats-new:feature'] }],
      siblings: [{ sources: ['whats-new:sibling'] }],
      industry: [{ sources: ['https://example.com/news'] }],
      longform: { sources: ['https://example.com/long'] },
      fofPick: { sources: ['https://example.com/pick'] },
    });
    expect(newsletterCoverage(issue)).toEqual([
      { source: 'whats-new:lead', featured: true },
      { source: 'whats-new:step', featured: true },
      { source: 'whats-new:feature', featured: false },
      { source: 'whats-new:sibling', featured: false },
      { source: 'https://example.com/news', featured: false },
      { source: 'https://example.com/long', featured: false },
      { source: 'https://example.com/pick', featured: false },
    ]);
  });

  it('lists a repeated source once, featured when any lead item cites it', () => {
    const issue = NewsletterIssueSchema.parse({
      ...sample(),
      anchorSteps: [{ sources: ['whats-new:both'] }],
      features: [{ sources: ['whats-new:both', 'whats-new:twice'] }, { sources: ['whats-new:twice'] }],
      longform: null,
      fofPick: null,
    });
    expect(newsletterCoverage(issue)).toEqual([
      { source: 'whats-new:both', featured: true },
      { source: 'whats-new:twice', featured: false },
    ]);
  });

  it('is empty when the issue cites nothing', () => {
    expect(newsletterCoverage(NewsletterIssueSchema.parse(sample()))).toEqual([]);
  });
});
