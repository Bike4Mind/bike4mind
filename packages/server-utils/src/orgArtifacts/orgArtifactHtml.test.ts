// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { OrgArtifactTooComplexError, cleanOrgArtifactHtml, prepareOrgArtifactFrame } from './orgArtifactHtml';

const PNG = 'data:image/png;base64,iVBORw0KGgo=';
const clean = (html: string) => cleanOrgArtifactHtml(html).html;
const bodyOf = (html: string) => new DOMParser().parseFromString(clean(html), 'text/html').body;

const ids = (count: number) => Array.from({ length: count }, (_, index) => `<b id=${index}>`).join('');

const numbered = (count: number) => Array.from({ length: count }, (_, index) => `a${index}`).join(' ');

describe('cleanOrgArtifactHtml', () => {
  it('keeps the content, layout and styling of an ordinary page', () => {
    const source = `<!DOCTYPE html><html lang="en"><head><title>T</title><style>.card{color:red}@media (max-width:600px){.card{color:blue}}</style></head>
      <body class="page"><h1 id="top">Agenda</h1><div class="card" style="padding: 4px" data-team="a" aria-label="Team">
      <table><tbody><tr><td colspan="2">1</td></tr></tbody></table><details open><summary>More</summary>x</details>
      <img src="${PNG}" alt="Chart"></div></body></html>`;
    const { html, notes } = cleanOrgArtifactHtml(source);

    expect(html).toMatch(/^<!DOCTYPE html><html lang="en">/i);
    for (const kept of [
      '.card{color:red}', '@media (max-width:600px)', '<body class="page">', '<h1 id="top">', 'style="padding: 4px"',
      'data-team="a"', 'aria-label="Team"', 'colspan="2"', '<details open', '<summary>More</summary>', PNG,
    ]) {
      expect(html).toContain(kept);
    } // prettier-ignore
    expect(notes).toEqual({ interactive: false, missingImages: 0, missingStyles: 0, oversizedStyles: 0 });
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
    '<svg><a><animate attributeName="href" to="https://x.test"/><text>x</text></a></svg>',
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
    expect(bodyOf('<form><my-card><p>Budget</p></my-card></form>').innerHTML).toBe('<div><p>Budget</p></div>');
  });

  it.each([
    ['a stylesheet inside a drawing', '<svg><style>.n{fill:red}</style><rect class="n"></rect></svg>'],
    [
      'labels a drawing chooses between',
      '<svg><switch><foreignObject><div>Label</div></foreignObject><text>Label</text></switch></svg>',
    ],
    ['a picture inside a drawing', `<svg><image width="4" href="${PNG}"></image></svg>`],
    ['a link inside a drawing', '<svg><a href="https://a.test/"><text>docs</text></a></svg>'],
    ['a shape reused by a name in another script', '<svg><use href="#\u7DDA"></use></svg>'],
    ['a formula', '<math display="block"><mfrac><mi>a</mi><mn>2</mn></mfrac></math>'],
    [
      'form labels and groups',
      '<fieldset class="f"><legend>L</legend><label for="a">Name</label><output>5</output></fieldset>',
    ],
    ['tick boxes', '<input type="checkbox" checked="" disabled=""> done'],
    ['content that starts closed', '<dialog><p>Later</p></dialog><div popover="" id="m">Menu</div>'],
    ['an old-style anchor', '<a name="legacy">L</a>'],
    ['line breaks at the start of a code block', '<pre>\n\n\nfoo</pre>'],
  ])('keeps %s', (_, source) => {
    expect(clean(source)).toBe(`<html><head></head><body>${source}</body></html>`);
    expect(cleanOrgArtifactHtml(source).notes).toEqual({
      interactive: false,
      missingImages: 0,
      missingStyles: 0,
      oversizedStyles: 0,
    });
  });

  it.each([
    '<textarea>notes</textarea>',
    '<select><option>1</option></select>',
    '<input value="x">',
    '<video></video>',
    '<canvas></canvas>',
  ])('says something will not work when it takes out %s', source => {
    expect(cleanOrgArtifactHtml(source)).toMatchObject({
      html: '<html><head></head><body></body></html>',
      notes: { interactive: true },
    });
  });

  it('says styles are missing when a script would have written them', () => {
    expect(cleanOrgArtifactHtml('<script src="https://cdn.tailwindcss.com"></script>').notes.missingStyles).toBe(1);
  });

  it('counts an outside picture in a drawing, and ignores an image with no address', () => {
    expect(cleanOrgArtifactHtml('<svg><image href="https://x.test/a"/></svg><img alt="">')).toEqual({
      html: '<html><head></head><body><svg></svg></body></html>',
      notes: { interactive: false, missingImages: 1, missingStyles: 0, oversizedStyles: 0 },
    });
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
    expect(notes).toEqual({ interactive: false, missingImages: 2, missingStyles: 2, oversizedStyles: 0 });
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

  it.each([
    `<style>.a{background:url(https://x.test/a);color:red}</style><p style="color:red;background:url(//x.test)">x</p>
     <a href="https://a.test">a</a><img src="https://x.test"><img src="${PNG}"><svg><path d="M0 0"/></svg>`,
    '<div><p>one<marquee><div>two</div></marquee></p></div>',
    '<ul><li>a<form><li>b</li></form></li></ul>',
    '<a href="https://a.test"><marquee><a href="https://b.test">x</a></marquee></a>',
    '<table><tr><td><form><tr><td>x</td></tr></form></td></tr></table>',
  ])('changes nothing when run again, so cleaning on show is safe: %s', source => {
    const once = clean(source);
    expect(cleanOrgArtifactHtml(once)).toEqual({
      html: once,
      notes: { interactive: false, missingImages: 0, missingStyles: 0, oversizedStyles: 0 },
    });
  });

  it.each([
    ['nesting', '<div>'.repeat(5_000) + 'x'],
    ['nesting in a tooltip', '<svg><title>' + '<b>'.repeat(20_000) + 'x'],
    ['elements', '<i></i>'.repeat(100_001)],
    ['attributes', `<p ${Array.from({ length: 500_001 }, (_, index) => `a${index}=">"`).join(' ')}>`],
    ['repeated formatting', `<div>${ids(500)}</div>${'<div>x</div>'.repeat(5_000)}`],
    ['repeated long values', `<div><b title="${'x'.repeat(100_000)}"></div>${'<div>x</div>'.repeat(300)}`],
    ['text', 'x'.repeat(10_000_001)],
  ])('refuses a page with far too much %s, and does so in bounded time', (_, source) => {
    const started = performance.now();
    expect(() => clean(source)).toThrow(OrgArtifactTooComplexError);
    expect(performance.now() - started).toBeLessThan(6_000);
  });

  it.each([
    ['closing tags left out of a list', '<ul>' + '<li>x'.repeat(40_000)],
    ['closing tags left out of a table', '<table>' + '<tr><td>1<td>2'.repeat(15_000)],
  ])('can show whatever it saved: %s', (_, source) => {
    expect(() => prepareOrgArtifactFrame(clean(source))).not.toThrow();
  });

  it.each([
    ['one long path', `<svg><path d="${'M0 0'.repeat(70_000)}"/></svg>`],
    ['one long comment', `<!--${'x '.repeat(130_000)}-->`],
    ['a long script', `<script>if(a<b)${'x<y;'.repeat(60_000)}</script>`],
    ['styling the parser cannot finish', '<p style=";;{}][{">x</p><style>{"</style>'],
  ])('accepts a page with %s', (_, source) => {
    expect(() => clean(source)).not.toThrow();
  });

  it('keeps formulas, with only the words of other markup inside them', () => {
    const math = bodyOf(
      '<math><mfenced><mi>x</mi></mfenced><mtext><span>unit</span><style>a{}</style></mtext><mzz><mn>2</mn></mzz></math>'
    ).querySelector('math');
    expect(math?.innerHTML).toBe('<mfenced><mi>x</mi></mfenced><mtext>unit</mtext><mn>2</mn>');
  });

  it('leaves the styling of a formula out of its text', () => {
    expect(clean('<math><style>.a{color:red}</style><mi>x</mi></math>')).not.toContain('color');
  });

  it('keeps the name a drawing gives itself, and the colours of an old-style page', () => {
    expect(clean('<svg aria-labelledby="t"><title id="t">Sales</title></svg>')).toContain(
      '<title id="t">Sales</title>'
    );
    expect(clean('<body bgcolor="black" text="white">x</body>')).toContain('<body bgcolor="black" text="white">');
  });

  it('says so when a drawing no longer moves', () => {
    const { html, notes } = cleanOrgArtifactHtml('<svg><circle r="1"><animateTransform type="rotate"/></circle></svg>');
    expect(html).not.toMatch(/animate/i);
    expect(notes.interactive).toBe(true);
  });

  it('finds an image that only its picture or a late-loading script names', () => {
    expect(clean(`<picture><source srcset="${PNG}"><img alt="Sales"></picture>`)).toContain(`src="${PNG}"`);
    const late = cleanOrgArtifactHtml('<img data-src="https://x.test/a" alt="Sales">');
    expect(late.notes.missingImages).toBe(1);
    expect(late.html).toContain('Image not included');
  });

  it.each([
    ['repeated tags with many attributes', `<div><b ${numbered(3_000)}></div>${'<div>x</div>'.repeat(5_000)}`],
    [
      'repeated tags with a very long attribute',
      `<div><b data-${'a'.repeat(1_000_000)}></div>${'<div>x</div>'.repeat(700)}`,
    ],
  ])('refuses a small page that grows huge: %s', (_, source) => {
    expect(() => clean(source)).toThrow(OrgArtifactTooComplexError);
  });

  it('keeps the tooltips in a chart', () => {
    const drawing = bodyOf('<svg><g><title>May: <b>4</b></title><path d="M0 0"/></g></svg>').querySelector('svg');
    expect(drawing?.innerHTML).toContain('<title>May: 4</title>');
  });

  it('uses the first image of a list for different screens when there is no other', () => {
    expect(clean(`<img srcset="${PNG} 1x, ${PNG} 2x">`)).toContain(`src="${PNG}"`);
    expect(cleanOrgArtifactHtml('<img srcset="https://x.test/a 1x">').notes.missingImages).toBe(1);
  });

  it('does not count embedded pictures toward the size limits', () => {
    expect(clean(`<img src="data:image/png;base64,${'A'.repeat(1_000_000)}">`)).toContain('AAAA');
  });

  it('survives styling nested far deeper than a real page', () => {
    const deep = 'f('.repeat(5_000);
    expect(cleanOrgArtifactHtml(`<style>${'a,'.repeat(300_000)}</style>`).notes).toMatchObject({
      missingStyles: 0,
      oversizedStyles: 1,
    });
    expect(() =>
      clean(
        `<p style="a:${deep}">x</p><svg><path fill="${deep}"/></svg><style>${'@media screen{'.repeat(5_000)}</style>`
      )
    ).not.toThrow();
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
      ['#b4m-link-0', '0'],
      ['#top', undefined],
      ['#b4m-link-1', '1'],
    ]);
    expect([...document.querySelectorAll('img')].map(img => img.dataset.b4mImage)).toEqual([undefined, '0']);
  });

  it('numbers a link inside a drawing', () => {
    const { html, links } = prepareOrgArtifactFrame('<svg><a xlink:href="https://a.test/"><text>x</text></a></svg>');
    expect(links).toEqual(['https://a.test/']);
    expect(html).toContain('data-b4m-link="0"');
  });

  it('numbers many images in a deep page quickly', () => {
    const page = '<div>'.repeat(400) + `<img src="${PNG}">`.repeat(20_000);
    const started = performance.now();
    expect(prepareOrgArtifactFrame(page).html).toContain('data-b4m-image="19999"');
    // Looking up from each image took over ten seconds.
    expect(performance.now() - started).toBeLessThan(5_000);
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
