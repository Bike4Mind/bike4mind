import { Script } from 'node:vm';
import { describe, expect, it } from 'vitest';
import { SCENE_PART_MAX_CHARS, buildAuthoredHtml, sceneProblems, type AuthoredScene } from './authoredScene';

const scene = (overrides: Partial<AuthoredScene> = {}): AuthoredScene => ({
  html: '<img id="hero" src="assets/hiker.png" alt=""><h1 id="title">Start planning</h1>',
  css: '#hero { position: absolute; } .bg { background: url("assets/map.svg"); }',
  script: "tl.fromTo('#title', { y: 40 }, { y: 0, duration: 0.5 }, 0.2);",
  ...overrides,
});
const ASSETS = ['hiker.png', 'map.svg'];
const problems = (overrides: Partial<AuthoredScene>) => sceneProblems(scene(overrides), ASSETS).join('\n');

describe('sceneProblems', () => {
  it('accepts a scene that uses only copied assets', () => {
    expect(sceneProblems(scene(), ASSETS)).toEqual([]);
  });

  it('accepts inline SVG with its namespace and fragment references', () => {
    const html =
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 9 9"><defs><path id="p" d="M0 0h9"/></defs><use href="#p"/></svg>';
    expect(problems({ html, css: '.a { fill: url(#p); content: "\\2014"; }' })).toBe('');
  });

  it.each([
    '<script>1</script>',
    '<style>a{}</style>',
    '<iframe src="assets/map.svg"></iframe>',
    '<video src="assets/hiker.png"></video>',
    '<AUDIO></AUDIO>',
    '<link rel="stylesheet" href="assets/map.svg">',
    '<meta http-equiv="refresh" content="0">',
    '<base href="assets/">',
    '<object data="assets/map.svg"></object>',
  ])('refuses the tag in %s', html => {
    expect(problems({ html })).toMatch(/is not allowed/);
  });

  it.each([
    '<img src="https://example.com/a.png">',
    '<img src="//example.com/a.png">',
    '<img src="&#104;ttps:example.com">',
    '<img src="../secret.png">',
    '<img src="/etc/hosts">',
    '<img src="assets/../../secret.png">',
    '<img src="assets/unknown.png">',
    '<img src=data:image/png;base64,AAAA>',
    '<img srcset="assets/hiker.png 2x">',
    '<svg><image xlink:href="file:secret.png"/></svg>',
    '<a href="javascript:alert(1)">x</a>',
    '<div style="background:url(http:x)"></div>',
  ])('refuses the reference in %s', html => {
    expect(problems({ html })).not.toBe('');
  });

  it('refuses event handlers, comments, broken tags and the reserved timing attributes', () => {
    expect(problems({ html: '<img src="assets/hiker.png" onload="x()">' })).toMatch(/onload/);
    expect(problems({ html: '<!-- a -->' })).toMatch(/comment/);
    expect(problems({ html: '<img src="assets/hiker.png"' })).toMatch(/never closed/);
    expect(problems({ html: '<div data-composition-src="assets/map.svg"></div>' })).toMatch(/data-composition-src/);
    expect(problems({ html: '<div id="root"></div>' })).toMatch(/root/);
  });

  it.each([
    '@import "assets/map.svg";',
    '.a { background: url(https://example.com/a.png) }',
    '.a { background: url(../a.png) }',
    '.a { background: image-set("a.png" 1x) }',
    '.a { background: \\75rl(a.png) }',
    '</style><script>1</script>',
  ])('refuses the CSS %s', css => {
    expect(problems({ css })).not.toBe('');
  });

  it.each([
    "fetch('assets/map.svg')",
    'new WebSocket(x)',
    'new XMLHttpRequest()',
    "import('assets/map.svg')",
    'navigator.sendBeacon(x)',
    "document.createElement('video')",
    'setTimeout(() => 1, 5)',
    'const a = Math.random()',
    'const a = Date.now()',
    "location.href = 'x'",
    "const a = 'https://example.com'",
    "const a = '</script>'",
    "hero.src = 'assets/unknown.png'",
    'window.__timelines = {}',
  ])('refuses the script %s', script => {
    expect(problems({ script })).not.toBe('');
  });

  it('reports a syntax error and a second timeline before any browser starts', () => {
    expect(problems({ script: 'tl.to(' })).toMatch(/does not parse/);
    expect(problems({ script: 'const tl = 1;' })).toMatch(/does not parse/);
  });

  it('refuses an oversized part and an empty scene', () => {
    expect(problems({ css: ' '.repeat(SCENE_PART_MAX_CHARS + 1) })).toMatch(/longer than/);
    expect(problems({ html: '  ' })).toMatch(/empty/);
  });

  it('checks shared styles by the same rules', () => {
    expect(sceneProblems(scene(), ASSETS, '@import "x";')).not.toEqual([]);
  });
});

describe('buildAuthoredHtml', () => {
  it('keeps an existing local shotFrame variable valid', () => {
    const scene = { html: '<div>Fixture</div>', css: '', script: 'const shotFrame = { width: 320 };' };
    expect(sceneProblems(scene, [])).toEqual([]);
    const built = buildAuthoredHtml({
      scene,
      sharedCss: '',
      size: { width: 320, height: 180 },
      aspectRatio: '16:9',
      durationSeconds: 1,
    });
    const script = /<script>([\s\S]*?)<\/script>/.exec(built)?.[1];
    expect(script).toContain(scene.script);
    expect(() => new Script(script ?? '')).not.toThrow();
  });

  const html = buildAuthoredHtml({
    scene: scene(),
    sharedCss: ':root { --ink: #fff; }',
    size: { width: 1920, height: 1080 },
    durationSeconds: 4,
  });

  it('sizes and times the shot and registers one timeline', () => {
    expect(html).toContain('data-width="1920" data-height="1080" data-duration="4"');
    expect(html.match(/gsap\.timeline\(/g)).toHaveLength(1);
    expect(html).toContain("window.__timelines['scene'] = tl;");
    expect(html.indexOf('--ink')).toBeLessThan(html.indexOf('#hero'));
  });

  it('tells the scene its shape and the room the captions take', () => {
    const tall = buildAuthoredHtml({
      scene: scene(),
      sharedCss: '',
      size: { width: 1080, height: 1920 },
      durationSeconds: 4,
      aspectRatio: '9:16',
      captionFraction: 0.25,
    });
    expect(tall).toContain('data-aspect="9:16"');
    expect(tall).toContain('--caption-space: 480px;');
    expect(tall).toContain('{"aspectRatio":"9:16","width":1080,"height":1920,"captionSpace":480}');
  });

  it('carries a content policy with no outside source, ahead of everything authored', () => {
    const policy = /Content-Security-Policy" content="([^"]+)"/.exec(html)![1]!;
    expect(policy).toContain("default-src 'none'");
    expect(policy).not.toMatch(/https?:|\*/);
    expect(html.indexOf('Content-Security-Policy')).toBeLessThan(html.indexOf('<style>'));
  });

  it('keeps replacement patterns in authored text as written', () => {
    const built = buildAuthoredHtml({
      scene: scene({ html: "<p>$& $1 $'</p>" }),
      sharedCss: '',
      size: { width: 1080, height: 1920 },
      durationSeconds: 3,
    });
    expect(built).toContain("<p>$& $1 $'</p>");
  });
});
