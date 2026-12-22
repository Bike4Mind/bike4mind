import type { NewsletterRenderOptions } from '../layouts/shared';

/** Sanitized sample issue (placeholder copy, example.com links) shared by the renderer, golden, route and worker tests. */
export const SAMPLE_ASSET_URL_PREFIX = 'https://cdn.example.com/email-assets';
export const SAMPLE_HERO_IMAGE = `${SAMPLE_ASSET_URL_PREFIX}/newsletters/2026-12/hero.png`;

export const SAMPLE_RENDER_OPTIONS: NewsletterRenderOptions = {
  assetUrlPrefix: SAMPLE_ASSET_URL_PREFIX,
  month: '2026-12',
  images: { [SAMPLE_HERO_IMAGE]: { width: 1200, height: 600 } },
};

/** Raw authored JSON, as a client would POST it; parse it with NewsletterIssueSchema before rendering. */
export const SAMPLE_ISSUE = {
  id: 'acme-a-2026-12',
  product: 'acme',
  take: 'a',
  layout: 'dispatch',
  subject: 'Sample subject line',
  preheader: 'Sample preheader that runs long enough to fill the inbox preview.',
  title: 'Sample title',
  subtitle: 'Sample subtitle',
  hero: {
    image: SAMPLE_HERO_IMAGE,
    alt: 'Sample alt text',
    caption: 'Sample caption',
    placeholder: 'Hero art wanted',
    videoUrl: 'https://video.example.com/watch',
  },
  poweredBy: { label: 'Voice by', name: 'Example Voice', url: 'https://voice.example.com/' },
  intro: ['Sample paragraph one with a [link](https://example.com/a).', 'Sample paragraph two.'],
  anchorSteps: [
    { title: '1. Sample step: start here', body: 'Step body one.' },
    { title: 'Sample step: then this', body: 'Step body two.' },
  ],
  brief: {
    whatsNew: 'Sample: the new thing',
    whoFor: 'Everyone',
    link: 'https://example.com/brief',
    expires: '[OFFER ENDS?]',
  },
  cta: { label: 'Sample button label', url: 'https://example.com/start', note: 'No card needed.' },
  features: [{ title: 'Feature one', body: 'Feature body.', url: 'https://example.com/f1' }],
  siblings: [
    { name: 'Sibling one', blurb: 'Blurb one.', url: 'https://one.example.com/' },
    { name: 'Sibling two', blurb: 'Blurb two.', url: 'https://two.example.com/' },
  ],
  industry: [
    { headline: 'News headline', body: 'News body.', url: 'https://news.example.com/story', source: 'Example News' },
  ],
  longform: { title: 'Long read', blurb: 'Long blurb.', url: 'https://example.com/long' },
  fofPick: { name: 'Pick', blurb: 'Pick blurb.', url: 'https://pick.example.com/', licence: 'MIT' },
  signoff: { text: 'Thanks for reading.', name: 'The Team', role: 'Example Co' },
  footer: {
    entity: 'Example Co',
    postalAddress: '1 Example Street, Example City',
    whySubscribed: 'You signed up at example.com.',
    missionLine: 'Tools for thinking.',
  },
};
