// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { cleanOrgArtifactHtml, prepareOrgArtifactFrame } from './orgArtifactHtml';

const PNG = 'data:image/png;base64,iVBORw0KGgo=';
const clean = (html: string) => cleanOrgArtifactHtml(html).html;
const bodyOf = (html: string) => new DOMParser().parseFromString(clean(html), 'text/html').body;

describe('cleanOrgArtifactHtml', () => {
  it('keeps the content, layout and styling of an ordinary page', () => {
    const source = `<!DOCTYPE html><html lang="en"><head><title>T</title><style>.card{color:red}@media (max-width:600px){.card{color:blue}}</style></head>
      <body class="page"><h1 id="top">Agenda</h1><div class="card" style="padding: 4px" data-team="a" aria-label="Team">
      <table><tbody><tr><td colspan="2">1</td></tr></tbody></table><details open><summary>More</summary>x</details>
      <img src="${PNG}" alt="Chart"></div></body></html>`;
    const { html, notes } = cleanOrgArtifactHtml(source);

    expect(html).toMatch(/^<!DOCTYPE html><html lang="en">/i);
    for (const kept of [
      '.card{color:red}', '@media (max-width:600px)', '<body class="page">', '<h1 id="top">', 'style="padding:4px"',
      'data-team="a"', 'aria-label="Team"', 'colspan="2"', '<details open', '<summary>More</summary>', PNG,
    ]) {
      expect(html).toContain(kept);
    } // prettier-ignore
    expect(notes).toEqual({ interactive: false, missingImages: 0, missingStyles: 0 });
  });

  it.each([
    ['a script', '<script>alert(1)</script>'],
    ['a module script', '<script type="module" src="https://x.test/a.js"></script>'],
    ['a handler', '<div onclick="alert(1)">x</div>'],
    ['a handler in other letter case', '<img src="x" OnErRoR=alert(1)>'],
    ['a handler on an SVG shape', '<svg onload="alert(1)"><path onclick="a()" d="M0 0"/></svg>'],
  ])('takes out %s and says the page was interactive', (_, source) => {
    const { html, notes } = cleanOrgArtifactHtml(source);
    expect(html).not.toMatch(/<script|\son\w+=|alert/i);
    expect(notes.interactive).toBe(true);
  });

  it('does not call a page with only data blocks interactive', () => {
    expect(cleanOrgArtifactHtml('<script type="application/json">{"a":1}</script>x').notes.interactive).toBe(false);
  });

  it.each([
    '<meta http-equiv="refresh" content="0;url=https://x.test">',
    '<base href="https://x.test/">',
    '<link rel="stylesheet" href="https://x.test/a.css">',
    '<iframe src="https://x.test"></iframe>',
    '<iframe srcdoc="<script>1</script>"></iframe>',
    '<object data="https://x.test"></object>',
    '<embed src="https://x.test">',
    '<form action="https://x.test"><input name="a"></form>',
    '<button formaction="https://x.test" type="submit">Go</button>',
    '<video src="https://x.test/v" poster="https://x.test/p"></video>',
    '<audio src="https://x.test/a"></audio>',
    '<picture><source srcset="https://x.test/a 2x"><img src="https://x.test/b"></picture>',
    '<img src="data:image/png;base64,AAAA" srcset="https://x.test/a 2x">',
    '<img src="//x.test/a">',
    '<img src=" https://x.test/a">',
    '<body background="https://x.test/a">',
    '<table background="https://x.test/a"><tr><td background="https://x.test/b">x</td></tr></table>',
    '<svg><image href="https://x.test/a"/><use href="https://x.test/a#b"/><use xlink:href="https://x.test/c#b"/></svg>',
    '<svg><foreignObject><img src="https://x.test/a"></foreignObject></svg>',
    '<svg><a href="https://x.test"><text>x</text></a><animate attributeName="href" to="https://x.test"/></svg>',
    '<svg><rect fill="url(https://x.test/a#b)"/><rect fill="u\\72l(https://x.test/a)"/></svg>',
    '<svg><style>@import "https://x.test/a.css";</style></svg>',
    '<style>@import url(https://x.test/a.css); .a{background:url("https://x.test/b")}</style>',
    '<div style="background-image:url(https://x.test/a)">x</div>',
    '<noscript><img src="https://x.test/a"></noscript>',
    '<template><img src="https://x.test/a"></template>',
    '<math><mtext><table><mglyph><style><!--</style><img title="--&gt;&lt;img src=https://x.test/a onerror=alert(1)&gt;">',
    '<q cite="javascript:alert(1)" ping="https://x.test">x</q>',
  ])('leaves nothing that loads from or sends the reader elsewhere: %s', source => {
    const loaded = [...bodyOf(source).ownerDocument.querySelectorAll('*')].flatMap(element =>
      [...element.attributes].filter(({ name }) => name !== 'title').map(({ value }) => value)
    );
    expect(loaded.join(' ')).not.toContain('x.test');
    expect(clean(source).replace(/title="[^"]*"/g, '')).not.toContain('x.test');
  });

  it('keeps the words of an element it does not allow', () => {
    expect(bodyOf('<form><my-card><p>Budget</p></my-card></form>').innerHTML).toBe('<p>Budget</p>');
  });

  it('keeps web and email links and places in the page, and no other address', () => {
    const body = bodyOf(
      `<a href="https://a.test/x?y=1">1</a><a href="mailto:a@b.test">2</a><a href="#top">3</a>
       <a href="javascript:alert(1)">4</a><a href=" java\nscript:alert(1)">5</a><a href="data:text/html,x">6</a>
       <a href="/api/me">7</a><a href="//x.test">8</a><a href="blob:https://a.test/1">9</a>`
    );
    expect([...body.querySelectorAll('a')].map(link => link.getAttribute('href'))).toEqual([
      'https://a.test/x?y=1',
      'mailto:a@b.test',
      '#top',
      ...Array(6).fill(null),
    ]);
  });

  it('marks and counts what it left out', () => {
    const { html, notes } = cleanOrgArtifactHtml(
      `<link rel="stylesheet" href="https://x.test/a.css"><style>@font-face{font-family:A;src:url(https://x.test/f)}</style>
       <img src="https://x.test/1" alt="Sales"><img src="/files/2"><img src="${PNG}">`
    );
    expect(notes).toEqual({ interactive: false, missingImages: 2, missingStyles: 2 });
    expect(html.match(/Image not included/g)).toHaveLength(2);
    expect(html).toContain('title="Sales"');
  });

  it('keeps a drawing with its gradients', () => {
    const html = clean(
      '<svg viewBox="0 0 9 9"><defs><linearGradient id="g"><stop offset="0" stop-color="red"/></linearGradient></defs><rect x="1" stroke-width="2" fill="url(#g)"/><use href="#g"/></svg>'
    );
    for (const kept of [
      'viewBox="0 0 9 9"',
      '<linearGradient id="g">',
      'fill="url(#g)"',
      'stroke-width="2"',
      'href="#g"',
    ])
      expect(html).toContain(kept);
  });

  it('keeps the labels a diagram puts inside its drawing', () => {
    const body = bodyOf('<svg><foreignObject width="9"><div class="label">Launch</div></foreignObject></svg>');
    expect(body.querySelector('svg .label')?.textContent).toBe('Launch');
  });

  it('changes nothing when run again, so cleaning on show is safe', () => {
    const once = clean(
      `<style>.a{background:url(https://x.test/a);color:red}</style><p style="color:red;background:url(//x.test)">x</p>
       <a href="https://a.test">a</a><img src="https://x.test"><img src="${PNG}"><svg><path d="M0 0"/></svg>`
    );
    expect(cleanOrgArtifactHtml(once)).toEqual({
      html: once,
      notes: { interactive: false, missingImages: 0, missingStyles: 0 },
    });
  });

  it('survives nesting far deeper than a real page', () => {
    expect(() => clean('<div>'.repeat(20_000) + '<script>1</script>')).not.toThrow();
  });
});

describe('prepareOrgArtifactFrame', () => {
  it('numbers links and images and keeps the web addresses out of the frame', () => {
    const { html, links } = prepareOrgArtifactFrame(
      `<a href="https://a.test/one">1</a><a href="#top">top</a><a href="mailto:a@b.test"><img src="${PNG}"></a><img src="${PNG}">`
    );
    const document = new DOMParser().parseFromString(html, 'text/html');

    expect(links).toEqual(['https://a.test/one', 'mailto:a@b.test']);
    expect(html).not.toMatch(/a\.test|b\.test/);
    expect([...document.querySelectorAll('a')].map(a => [a.getAttribute('href'), a.dataset.b4mLink])).toEqual([
      [null, '0'],
      ['#top', undefined],
      [null, '1'],
    ]);
    expect([...document.querySelectorAll('img')].map(img => img.dataset.b4mImage)).toEqual([undefined, '0']);
  });

  it('ignores numbers the page brought itself', () => {
    const { html, links } = prepareOrgArtifactFrame('<b data-b4m-link="0" DATA-B4M-IMAGE="0">x</b>');
    expect(links).toEqual([]);
    expect(html).not.toContain('b4m');
  });

  it('cleans what it is given, whatever was stored', () => {
    expect(prepareOrgArtifactFrame('<img src=x onerror=alert(1)><script>1</script>').html).not.toMatch(
      /script|onerror/
    );
  });
});
