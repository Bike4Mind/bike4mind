import { describe, expect, it } from 'vitest';
import { sanitizeCss } from './sanitizeCss';

const sheet = sanitizeCss;

describe('sanitizeCss', () => {
  it.each([
    '.a{color:red;margin:0 auto}',
    '.md\\:flex{display:flex}',
    ':root{--gap:4px;--shadow:0 1px 2px rgba(0,0,0,.2)}',
    '@media (min-width:40em){.a{gap:var(--gap)}}',
    '@keyframes in{from{opacity:0}to{opacity:1}}',
    '.a{background:url(data:image/png;base64,AAAA)}',
    '.a{fill:url(#g)}',
    '@font-face{font-family:A;src:url(data:font/woff2;base64,AAAA)format("woff2")}',
    '.a{background:image-set("data:image/png;base64,AAAA" type("image/png") 1x)}',
    '.a{background:image-set( "data:image/png;base64,AAAA" type( "image/png" ) 1x )}',
    'a::part(image){color:red}',
    '.card{> .hero-image{width:100%}}',
    '.a\\@md{color:red}',
    '.a::before{content:"\\201C"}',
    '.a{color:red}\n{"',
  ])('keeps %s as it is', css => {
    expect(sheet(css)).toEqual({ css, outsideReferences: 0 });
  });

  it.each([
    '@import "https://x.test/a.css";',
    '@import url(//x.test/a.css) screen;',
    '@IMPORT "//x.test/a.css";',
    '@\\69mport "//x.test/a.css";',
    '.a{background:url(https://x.test/a)}',
    '.a{background:URL( "//x.test/a" )}',
    '.a{background:u\\72l(//x.test/a)}',
    '.a{background:url(\\68ttps://x.test/a)}',
    '.a{background:url(/api/x.test)}',
    '.a{background:image-set("//x.test/a" 1x)}',
    '.a{background:-webkit-image-set(url(//x.test/a) 1x)}',
    '.a{background:src("//x.test/a")}',
    '.a{background:image-set(attr(data-u) 1x, "//x.test/a" 2x)}',
    '.a{--bg:url(//x.test/a);background:var(--bg)}',
    '.a{--bg:{background:url(//x.test/a)}}',
    '@font-face{font-family:A;src:url(//x.test/a) format("woff2"),local(B)}',
    '@media print{.a{background:url(//x.test/a)}}',
    '.a{&:hover{background:url(//x.test/a)}}',
    '.a{cursor:url(//x.test/a),auto}',
    '.a{background:url(//x.test/a',
    '.a{background:url("//x.test/a',
    ".a{background:url('//x.test/a",
    '.a{background:url("//x.test/a"',
    '.a{background:image-set("//x.test/a',
    '.a{background:-webkit-image-set(url("//x.test/a',
    '.a{color:red;;}}} .b{background:url(//x.test/a)}',
    '.a{background:\u00d7url(//x.test/a)}',
    '.a{background:i\\6d age-set("//x.test/a" 1x)}',
    '.a{background:image-set([ ) "//x.test/a" ] 1x)}',
    '.a{background:url("//x.test/a" , "b")}',
    '.a{@import "//x.test/a"}',
    '@import ({)};} "//x.test/a.css";',
  ])('leaves no outside address in %s', css => {
    expect(sheet(css).css).not.toContain('x.test');
  });

  it('does not join what stood on either side of a rule it takes out', () => {
    const once = sheet('a{b:u@import;rl(//x.test/a)}').css;
    expect(sheet(once)).toEqual({ css: once, outsideReferences: 0 });
  });

  it('gives up on far more styling than a real page has', () => {
    expect(sheet('a,'.repeat(300_000))).toEqual({ css: '', outsideReferences: 0, tooLarge: true });
  });

  it('counts each outside reference once and keeps the rest of the rule', () => {
    expect(sheet('.a{background:#fff url(//x.test/a) no-repeat;color:red}')).toEqual({
      css: '.a{background:#fff url(data:,) no-repeat;color:red}',
      outsideReferences: 1,
    });
  });

  it('takes out a picture whose address is only known in the browser', () => {
    expect(sheet('.a{--u:"//x.test/a";background:image-set(var(--u) 1x);color:red}').css).toBe(
      '.a{--u:"//x.test/a";background:url(data:,);color:red}'
    );
  });

  it('cannot close the style element it is put back into', () => {
    expect(sheet('.a::before{content:"</style><b>"}').css).not.toContain('</');
  });

  it('keeps words apart where a comment stood between them', () => {
    expect(sheet('.a{margin:1px/* gap */2px}').css).toBe('.a{margin:1px/**/2px}');
  });

  it.each([
    ['brackets that never return in the parser', ';;{}][{'],
    ['deep nesting behind comments', '@media x{/*}*/'.repeat(3_000)],
    ['deep nesting', 'f('.repeat(100_000)],
    ['many unclosed functions', 'image-set('.repeat(60)],
  ])('returns quickly for %s', (_, css) => {
    const started = performance.now();
    const once = sheet(css).css;
    expect(sheet(once).css).toBe(once);
    expect(performance.now() - started).toBeLessThan(1_000);
  });

  it('handles a style attribute', () => {
    expect(sanitizeCss('color:red;background:url(//x.test/a)')).toEqual({
      css: 'color:red;background:url(data:,)',
      outsideReferences: 1,
    });
  });
});
