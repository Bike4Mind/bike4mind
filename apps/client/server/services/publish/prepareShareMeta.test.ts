import { afterEach, describe, it, expect, vi } from 'vitest';
import { defaultShareImage, prepareShareMeta, prepareShareTokenMeta, stripToText } from './prepareShareMeta';

describe('stripToText', () => {
  it('drops script/style contents rather than surfacing them as excerpt text', () => {
    const html =
      '<html><head><style>.a{color:red}</style></head><body><script>evil()</script><p>Hello world</p></body></html>';
    expect(stripToText(html, 500)).toBe('Hello world');
  });

  it('decodes common entities and collapses whitespace', () => {
    const html = '<p>Tom&nbsp;&amp;   Jerry\n\n\n&lt;live&gt;</p>';
    expect(stripToText(html, 500)).toBe('Tom & Jerry <live>');
  });

  it('joins inline tags to adjacent text but keeps block tags as word boundaries', () => {
    const html = '<p>Introducing <strong>Sunbeam</strong>, a <a href="/x">new</a> <em>feature</em>.</p><p>Next</p>';
    expect(stripToText(html, 500)).toBe('Introducing Sunbeam, a new feature. Next');
  });

  it('truncates with an ellipsis when longer than max', () => {
    const html = '<p>' + 'a'.repeat(100) + '</p>';
    const out = stripToText(html, 20);
    expect(out.endsWith('...')).toBe(true);
    expect(out.length).toBe(20);
  });

  it('returns empty for empty input', () => {
    expect(stripToText('', 500)).toBe('');
  });

  it('leaves no space before punctuation that follows inline formatting', () => {
    expect(stripToText('<p>Introducing <strong>Sunbeam</strong>, a feature.</p>', 500)).toBe(
      'Introducing Sunbeam, a feature.'
    );
    expect(stripToText('<p><b>word</b>, <em>this</em>; <a href="/x">link</a>! <code>x</code>?</p>', 500)).toBe(
      'word, this; link! x?'
    );
  });

  it('keeps spacing between inline elements and around words that already had it', () => {
    expect(stripToText('<p>a <b>bold</b> and <i>italic</i> <span>text</span></p>', 500)).toBe(
      'a bold and italic text'
    );
  });

  it('joins text split by inline tags inside a word, as a browser renders it', () => {
    expect(stripToText('<p>H<sub>2</sub>O and E=mc<sup>2</sup></p>', 500)).toBe('H2O and E=mc2');
    expect(stripToText('<p>un<span class="hl">believ</span>able and re<i>do</i></p>', 500)).toBe(
      'unbelievable and redo'
    );
  });

  it('matches inline tags case-insensitively and with attributes', () => {
    expect(stripToText('<P>Meet <STRONG>Sunbeam</STRONG>, then <A HREF="/x" class="y">read</A>.</P>', 500)).toBe(
      'Meet Sunbeam, then read.'
    );
  });

  it('still separates block elements and line breaks', () => {
    expect(stripToText('<h1>Title</h1><p>One</p><p>Two<br>Three</p><ul><li>A</li><li>B</li></ul>', 500)).toBe(
      'Title One Two Three A B'
    );
  });

  it('does not mistake block tags sharing an inline prefix for inline tags', () => {
    expect(stripToText('<p>One</p><pre>two</pre><section>three</section><blockquote>four</blockquote>', 500)).toBe(
      'One two three four'
    );
    expect(stripToText('<b-card>One</b-card><data-grid>Two</data-grid>', 500)).toBe('One Two');
  });
});

describe('prepareShareMeta', () => {
  it('emits og:*, twitter:*, description, and canonical for a public share', () => {
    const { metaTags } = prepareShareMeta({
      title: 'Hello',
      description: 'A short description',
      canonicalUrl: 'https://example.com/p/u/scope/slug',
      rawUrl: 'https://example.com/p/u/scope/slug?format=raw',
      siteName: 'ExampleApp',
    });

    expect(metaTags).toContain('<meta name="description" content="A short description">');
    expect(metaTags).toContain('<meta property="og:title" content="Hello">');
    // Unfurl surfaces (og:/twitter:description) carry the brand CTA; the plain
    // search-snippet description above stays CTA-free.
    expect(metaTags).toContain(
      '<meta property="og:description" content="A short description - Build and share with ExampleApp.">'
    );
    expect(metaTags).toContain('<meta property="og:type" content="article">');
    expect(metaTags).toContain('<meta property="og:url" content="https://example.com/p/u/scope/slug">');
    expect(metaTags).toContain('<meta property="og:site_name" content="ExampleApp">');
    expect(metaTags).toContain('<meta name="twitter:card" content="summary">');
    expect(metaTags).toContain('<meta name="twitter:title" content="Hello">');
    expect(metaTags).toContain(
      '<meta name="twitter:description" content="A short description - Build and share with ExampleApp.">'
    );
    expect(metaTags).toContain('<link rel="canonical" href="https://example.com/p/u/scope/slug">');
  });

  it('emits no image meta - owner-only artifact thumbnails must never become an unfurl image', () => {
    const { metaTags, noscriptBody } = prepareShareMeta({
      title: 'Hello',
      description: 'A short description',
      bodyForExcerpt: '<p>Body</p>',
      canonicalUrl: 'https://example.com/p/u/scope/slug',
      siteName: 'ExampleApp',
    });

    expect(`${metaTags}\n${noscriptBody}`).not.toMatch(/og:image|twitter:image|publish-thumbnails|<img/);
    expect(metaTags).toContain('<meta name="twitter:card" content="summary">');
  });

  it('omits the unfurl CTA when no siteName is configured (fork-safe neutral default)', () => {
    const { metaTags } = prepareShareMeta({
      title: 'Hello',
      description: 'A short description',
      canonicalUrl: 'https://example.com/p/u/scope/slug',
    });
    expect(metaTags).toContain('<meta property="og:description" content="A short description">');
    expect(metaTags).not.toContain('Build and share with');
  });

  it('escapes title/description/URL to prevent breakout in meta attributes', () => {
    const { metaTags, noscriptBody } = prepareShareMeta({
      title: 'Tom & Jerry "<script>alert(1)</script>"',
      description: 'A "risky" & <bad> desc',
      canonicalUrl: 'https://example.com/p/u/scope/slug?x="y"',
    });
    expect(metaTags).not.toContain('<script>alert');
    expect(metaTags).toContain('Tom &amp; Jerry &quot;&lt;script&gt;alert(1)&lt;/script&gt;&quot;');
    expect(metaTags).toContain('A &quot;risky&quot; &amp; &lt;bad&gt; desc');
    expect(metaTags).toContain('x=&quot;y&quot;');
    expect(noscriptBody).toContain('Tom &amp; Jerry &quot;&lt;script&gt;');
    expect(noscriptBody).not.toContain('<script>');
  });

  it('derives the description from the body excerpt when no description is provided', () => {
    const { metaTags } = prepareShareMeta({
      title: 'Hello',
      bodyForExcerpt: '<html><body><p>This body text should become the description fallback.</p></body></html>',
      canonicalUrl: 'https://example.com/p/u/scope/slug',
    });
    expect(metaTags).toContain('This body text should become the description fallback.');
  });

  it('omits description meta when neither description nor excerpt is available', () => {
    const { metaTags } = prepareShareMeta({
      title: 'Hello',
      canonicalUrl: 'https://example.com/p/u/scope/slug',
    });
    expect(metaTags).not.toContain('<meta name="description"');
    expect(metaTags).not.toContain('<meta property="og:description"');
    expect(metaTags).not.toContain('<meta name="twitter:description"');
    // Title / og:type / canonical still emit unconditionally.
    expect(metaTags).toContain('<meta property="og:title" content="Hello">');
    expect(metaTags).toContain('<meta property="og:type" content="article">');
  });

  it('emits a <link rel="alternate"> only when a raw URL is provided', () => {
    const with_raw = prepareShareMeta({
      title: 'Hello',
      canonicalUrl: 'https://example.com/p/u/scope/slug',
      rawUrl: 'https://example.com/p/u/scope/slug?format=raw',
    });
    expect(with_raw.alternateLink).toContain('rel="alternate"');
    expect(with_raw.alternateLink).toContain('type="text/plain"');
    expect(with_raw.alternateLink).toContain('href="https://example.com/p/u/scope/slug?format=raw"');

    const without_raw = prepareShareMeta({
      title: 'Hello',
      canonicalUrl: 'https://example.com/p/u/scope/slug',
    });
    expect(without_raw.alternateLink).toBe('');
  });

  it('noscript body carries the title and (when derivable) a plain-text excerpt', () => {
    const { noscriptBody } = prepareShareMeta({
      title: 'Hello',
      bodyForExcerpt: '<html><body><h1>Ignore</h1><p>Body text extracted for agents.</p></body></html>',
      canonicalUrl: 'https://example.com/p/u/scope/slug',
      rawUrl: 'https://example.com/p/u/scope/slug?format=raw',
    });
    expect(noscriptBody.startsWith('<noscript>')).toBe(true);
    expect(noscriptBody).toContain('<h1>Hello</h1>');
    expect(noscriptBody).toContain('Body text extracted for agents.');
    expect(noscriptBody).toContain('View as plain text');
    expect(noscriptBody).toContain('href="https://example.com/p/u/scope/slug?format=raw"');
  });

  it('omits the raw-link paragraph in the noscript when no rawUrl is provided', () => {
    const { noscriptBody } = prepareShareMeta({
      title: 'Hello',
      description: 'desc',
      canonicalUrl: 'https://example.com/p/u/scope/slug',
    });
    expect(noscriptBody).not.toContain('View as plain text');
  });
});

describe('share image', () => {
  const image = { url: 'https://cdn.example.com/card.png?a=1&b="2"', alt: 'Example <App>' };

  it('emits og:image and a large twitter card when an image is given, escaped', () => {
    const { metaTags } = prepareShareMeta({
      title: 'Hello',
      canonicalUrl: 'https://example.com/p/u/scope/slug',
      image,
    });

    expect(metaTags).toContain(
      '<meta property="og:image" content="https://cdn.example.com/card.png?a=1&amp;b=&quot;2&quot;">'
    );
    expect(metaTags).toContain('<meta property="og:image:alt" content="Example &lt;App&gt;">');
    expect(metaTags).toContain('<meta name="twitter:card" content="summary_large_image">');
    expect(metaTags).toContain(
      '<meta name="twitter:image" content="https://cdn.example.com/card.png?a=1&amp;b=&quot;2&quot;">'
    );
    expect(metaTags).toContain('<meta name="twitter:image:alt" content="Example &lt;App&gt;">');
  });

  it('omits the alt tags when the image has no alt text', () => {
    const { metaTags } = prepareShareMeta({
      title: 'Hello',
      canonicalUrl: 'https://example.com/p/u/scope/slug',
      image: { url: 'https://cdn.example.com/card.png' },
    });
    expect(metaTags).toContain('og:image"');
    expect(metaTags).not.toContain('image:alt');
  });
});

describe('defaultShareImage', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('reads an https URL from PUBLISH_SHARE_IMAGE_URL, using the site name as alt text', () => {
    vi.stubEnv('PUBLISH_SHARE_IMAGE_URL', ' https://cdn.example.com/card.png ');
    expect(defaultShareImage('ExampleApp')).toEqual({ url: 'https://cdn.example.com/card.png', alt: 'ExampleApp' });
    expect(defaultShareImage()).toEqual({ url: 'https://cdn.example.com/card.png', alt: undefined });
  });

  it.each(['', 'http://cdn.example.com/card.png', '/share-card.png', 'not a url', 'javascript:alert(1)'])(
    'returns nothing for %j',
    value => {
      vi.stubEnv('PUBLISH_SHARE_IMAGE_URL', value);
      expect(defaultShareImage('ExampleApp')).toBeUndefined();
    }
  );
});

describe('prepareShareTokenMeta', () => {
  it('carries the title, author description, site and image', () => {
    const { metaTags } = prepareShareTokenMeta({
      title: 'Hello <World>',
      description: 'Author summary.',
      siteName: 'ExampleApp',
      image: { url: 'https://cdn.example.com/card.png', alt: 'ExampleApp' },
    });

    expect(metaTags).toContain('<meta name="description" content="Author summary.">');
    expect(metaTags).toContain('<meta property="og:title" content="Hello &lt;World&gt;">');
    expect(metaTags).toContain(
      '<meta property="og:description" content="Author summary. - Build and share with ExampleApp.">'
    );
    expect(metaTags).toContain('<meta property="og:type" content="article">');
    expect(metaTags).toContain('<meta property="og:site_name" content="ExampleApp">');
    expect(metaTags).toContain('<meta property="og:image" content="https://cdn.example.com/card.png">');
    expect(metaTags).toContain('<meta name="twitter:card" content="summary_large_image">');
    expect(metaTags).toContain('<meta name="twitter:title" content="Hello &lt;World&gt;">');
  });

  it('never carries a URL, canonical, alternate or noscript excerpt', () => {
    const out = prepareShareTokenMeta({ title: 'Hello', description: 'Author summary.', siteName: 'ExampleApp' });

    expect(out.metaTags).not.toMatch(/og:url|rel="canonical"|rel="alternate"/);
    expect(out.noscriptBody).toBe('');
    expect(out.alternateLink).toBe('');
    expect(out.metaTags).toContain('<meta name="twitter:card" content="summary">');
  });

  it('clamps a long author description like the public card does', () => {
    const { metaTags } = prepareShareTokenMeta({ title: 'Hello', description: 'x'.repeat(400) });
    expect(metaTags).toContain(`<meta name="description" content="${'x'.repeat(297)}...">`);
  });

  it('emits only the brand line, or nothing, when there is no description', () => {
    expect(prepareShareTokenMeta({ title: 'Hello', siteName: 'ExampleApp' }).metaTags).toContain(
      '<meta property="og:description" content="Build and share with ExampleApp.">'
    );
    expect(prepareShareTokenMeta({ title: 'Hello' }).metaTags).not.toMatch(/description/);
  });
});
