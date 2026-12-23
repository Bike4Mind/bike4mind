import { describe, expect, it } from 'vitest';
import {
  SCENE_TEMPLATES,
  overlayWords,
  pickSceneTemplate,
  sceneContrast,
  scenePalette,
  sceneShot,
  sceneStat,
  sceneWords,
  punchyPhrase,
  screenIndex,
  type SceneTemplate,
} from './sceneStyle';
import { buildSceneHtml, sceneLayout, SCENE_SNAPSHOT_FRACTION, type SceneInput } from './sceneTemplates';

const words = { headline: 'Run further every day', body: 'Meet the new shoe' };

const scene = (overrides: Partial<SceneInput> = {}): SceneInput => ({
  template: 'kinetic-headline',
  words,
  colors: ['#ff5500', '#0066ff'],
  screenFile: 'screen.png',
  size: { width: 1920, height: 1080 },
  durationSeconds: 4,
  ...overrides,
});

const sampleWords: Record<SceneTemplate, SceneInput['words']> = {
  'kinetic-headline': words,
  'stat-count': { headline: '3x faster checkout', body: 'Measured across stores' },
  statement: words,
  'problem-solution': { headline: 'From slow checkout to one tap pay', body: 'Checkout, fixed' },
  'end-card': { headline: 'Acme', body: 'Shop now' },
  'product-screen': { headline: 'Plan every hike in one place', body: 'Routes, gear and friends' },
};

describe('pickSceneTemplate', () => {
  const shot = (intent: string | undefined, headline = 'Better every day', extra = {}) => ({
    text: { headline, body: 'Body copy' },
    ...(intent && { intent }),
    ...extra,
  });

  it('picks from the intent first', () => {
    expect(pickSceneTemplate(shot('call to action'))).toBe('end-card');
    expect(pickSceneTemplate(shot('hook'))).toBe('kinetic-headline');
    expect(pickSceneTemplate(shot('product reveal'))).toBe('statement');
    expect(
      pickSceneTemplate(shot('proof', 'Loved by teams', { text: { headline: 'Loved', body: '40% fewer returns' } }))
    ).toBe('stat-count');
  });

  it('draws a contrast only when the words spell out a before and an after', () => {
    expect(pickSceneTemplate(shot('introduce the solution', 'Meet Acme'))).not.toBe('problem-solution');
    expect(
      pickSceneTemplate({
        text: { headline: 'Hook', body: 'Your team loses ten hours a week to spreadsheets.' },
        intent: 'show the problem',
      })
    ).not.toBe('problem-solution');
    expect(pickSceneTemplate(shot(undefined, 'From spreadsheets to one dashboard'))).toBe('problem-solution');
    expect(sceneContrast({ headline: 'Before: chaos. After: calm' })).toEqual({ before: 'chaos', after: 'calm' });
    expect(sceneContrast({ headline: 'Hook', body: 'Ten tabs -> one app' })).toEqual({
      before: 'Ten tabs',
      after: 'one app',
    });
  });

  it('does not take a close-up or a shop mid-video for the end card', () => {
    expect(pickSceneTemplate(shot('product close-up', 'The sole', { index: 1, count: 4 }))).not.toBe('end-card');
    expect(pickSceneTemplate(shot('show how the shop works', 'Browse', { index: 1, count: 4 }))).not.toBe('end-card');
    expect(pickSceneTemplate(shot('shop now'))).toBe('end-card');
  });

  it('needs a number for a stat', () => {
    expect(pickSceneTemplate(shot(undefined, '3x faster checkout', { index: 2, count: 5 }))).toBe('stat-count');
    expect(pickSceneTemplate(shot(undefined, 'Since 2024', { index: 0 }))).toBe('kinetic-headline');
  });

  it('shows a product screen on every shot but the hook and the end card when screens exist', () => {
    const screens = { screens: true };
    expect(pickSceneTemplate(shot('product reveal'), screens)).toBe('product-screen');
    expect(pickSceneTemplate(shot('benefit'), screens)).toBe('product-screen');
    expect(pickSceneTemplate(shot('hook'), screens)).toBe('kinetic-headline');
    expect(pickSceneTemplate(shot('call to action'), screens)).toBe('end-card');
    expect(pickSceneTemplate(shot(undefined, '3x faster', { index: 1, count: 4 }), screens)).toBe('product-screen');
    expect(pickSceneTemplate(shot(undefined, 'Start', { index: 0, count: 4 }), screens)).toBe('kinetic-headline');
    expect(pickSceneTemplate(shot(undefined, 'Bye', { index: 3, count: 4 }), screens)).toBe('end-card');
    expect(pickSceneTemplate(shot('product reveal'))).toBe('statement');
  });

  it('spreads screens across shots by position', () => {
    expect([0, 1, 2, 3].map(index => screenIndex({ index }, 3))).toEqual([0, 1, 2, 0]);
    expect(screenIndex({}, 2)).toBe(0);
    expect(screenIndex({ index: 5 }, 0)).toBe(0);
  });

  it('falls back on the shot position, the same way every time', () => {
    expect(pickSceneTemplate(shot(undefined, 'Hello', { index: 0, count: 4 }))).toBe('kinetic-headline');
    expect(pickSceneTemplate(shot(undefined, 'Bye', { index: 3, count: 4 }))).toBe('end-card');
    const middle = shot(undefined, 'Made for the city', { index: 1, count: 4 });
    expect(['statement', 'kinetic-headline']).toContain(pickSceneTemplate(middle));
    expect(pickSceneTemplate(middle)).toBe(pickSceneTemplate({ ...middle }));
  });
});

describe('scene words and stats', () => {
  it('reads the words, intent and position from the request options', () => {
    const request = {
      prompt: 'a runner',
      line: 'Run further.',
      options: { title: 'Hook', description: 'Meet the shoe', intent: 'Launch', shotIndex: 2, shotCount: 5 },
    };
    expect(sceneWords(request)).toEqual({ headline: 'Run further.', body: 'Meet the shoe', kicker: 'Launch' });
    expect(sceneShot(request)).toMatchObject({ intent: 'Launch', index: 2, count: 5 });
    expect(sceneWords({ line: 'Run further.' })).toEqual({ headline: 'Run further.' });
  });

  it('uses ad copy for the headline and the title only as a last resort', () => {
    const captioned = {
      line: 'Run further.',
      options: { title: 'Hook', description: 'Meet the shoe', captions: true },
    };
    expect(sceneWords(captioned)).toEqual({ headline: 'Meet the shoe' });
    expect(sceneWords({ line: 'Run further.', options: { title: 'CTA', captions: true } })).toEqual({
      headline: 'Run further.',
    });
    expect(sceneWords({ options: { title: 'CTA', description: 'Start free today' } })).toEqual({
      headline: 'Start free today',
    });
    expect(sceneWords({ options: { title: 'CTA' } })).toEqual({ headline: 'CTA' });
  });

  it('never shows the shot title over a captioned, description-less shot with a voice line', () => {
    const shot = {
      line: 'Five AI tools. One studio that turns your brief into a finished ad.',
      options: { title: 'Studio timeline', intent: 'Showcase', captions: true },
    };
    expect(sceneWords(shot)).toEqual({ headline: 'Five AI tools.', kicker: 'Showcase' });
    expect(punchyPhrase('Drop in your files, and Bike4Mind writes every shot for you')).toBe('Drop in your files');
    expect(punchyPhrase('Every file you upload lives in one searchable library.')).toBe(
      'Every file you upload lives in one searchable library.'
    );
    expect(punchyPhrase('Every single file you upload today lives in one place for good')).toBe(
      'Every single file you upload today'
    );
    expect(punchyPhrase('All of your files and all of the chats live together forever')).toBe('All of your files');
  });

  it('finds a number worth counting, but not a year or a one', () => {
    expect(sceneStat('Save $1,200 a year')).toMatchObject({ value: 1200, prefix: '$', match: '$1,200' });
    expect(sceneStat('40% fewer returns')).toMatchObject({ value: 40, suffix: '%' });
    expect(sceneStat('Since 2024')).toBeUndefined();
    expect(sceneStat('Only 1 step')).toBeUndefined();
    expect(sceneStat('3x faster checkout')).toMatchObject({ value: 3, suffix: 'x', match: '3x' });
    expect(sceneStat('Up to 10k users')).toMatchObject({ value: 10, suffix: 'k' });
    expect(sceneStat('24/7 support')).toBeUndefined();
    expect(sceneStat('B2B made easy')).toBeUndefined();
    expect(sceneStat('Set up in 5-10 minutes')).toBeUndefined();
    expect(sceneStat('Save 2.5GB')).toBeUndefined();
    expect(sceneStat('Model A1,200')).toBeUndefined();
    expect(sceneStat('In 2024 we saved 40%')).toMatchObject({ match: '40%', value: 40 });
    expect(sceneStat('Save $1,200.50')).toMatchObject({ match: '$1,200.50', value: 1200.5 });
  });

  it('shows only the voice line over an outside image, and only with captions off', () => {
    const request = { line: 'Run further.', options: { title: 'Hook' } };
    expect(overlayWords(request)).toEqual({ headline: '' });
    expect(overlayWords({ ...request, options: { title: 'Hook', captions: true } })).toEqual({ headline: '' });
    expect(overlayWords({ ...request, options: { title: 'Hook', captions: false } })).toEqual({
      headline: 'Run further.',
    });
  });
});

describe('scenePalette', () => {
  it("reads as the product's own background, text and accent", () => {
    expect(scenePalette(['#0b6bcb', '#0e1214', '#d1e4f4'])).toEqual({
      background: '#0e1214',
      ink: '#d1e4f4',
      accent: '#0b6bcb',
      accentInk: '#ffffff',
    });
    expect(scenePalette(['#FF5500', 'not-a-colour'])).toMatchObject({ background: '#ff5500', ink: '#111111' });
  });

  it('takes the background from the shot image only without brand colours, else a plain surface', () => {
    expect(scenePalette([], '#102030')).toMatchObject({ background: '#102030', ink: '#ffffff', accent: '#ffffff' });
    expect(scenePalette(['#0b6bcb'], '#102030').background).toBe('#0b6bcb');
    expect(scenePalette([])).toEqual({
      background: '#f5f5f5',
      ink: '#111111',
      accent: '#111111',
      accentInk: '#ffffff',
    });
  });
});

describe('buildSceneHtml', () => {
  it.each(SCENE_TEMPLATES)('draws %s as its own finite, offline composition', template => {
    const html = buildSceneHtml(scene({ template, words: sampleWords[template] }));
    expect(html).toContain(`data-layout="${template}"`);
    expect(html).toContain('data-composition-id="scene" data-no-timeline');
    expect(html).toContain('data-width="1920" data-height="1080" data-duration="4"');
    expect(html).not.toMatch(/<script|https?:|infinite|url\(/);
    expect(html).toBe(buildSceneHtml(scene({ template, words: sampleWords[template] })));
  });

  it('keeps scene text out of the bottom of the frame for captions', () => {
    for (const template of SCENE_TEMPLATES) {
      const html = buildSceneHtml(
        scene({ template, words: sampleWords[template], size: { width: 1080, height: 1920 } })
      );
      expect(html).toContain('.safe { position: absolute; top: 7%; left: 7%; right: 7%; bottom: 22%;');
      const bottoms = [...html.matchAll(/[{;]\s*bottom:\s*([\d.]+)%/g)].map(m => Number(m[1]));
      expect(bottoms.every(value => value >= 22)).toBe(true);
      expect(html.indexOf('class="safe')).toBeLessThan(html.search(/class="(headline|stat|panel)/));
    }
  });

  it.each([[[]], [['#0b6bcb', '#0e1214']]])('draws a flat background with no built-in palette for %j', colors => {
    for (const template of SCENE_TEMPLATES) {
      const html = buildSceneHtml(scene({ template, words: sampleWords[template], colors }));
      expect(html).not.toMatch(/5b2bff|ff3d81|ffb703|gradient|class="(blob|glow|sheen|bg)/i);
      expect(html).toContain(`background: ${colors.length ? '#0e1214' : '#f5f5f5'}; }`);
    }
    const overlay = buildSceneHtml(scene({ imageFile: 'keyframe.jpg', colors }));
    expect(overlay).not.toMatch(/5b2bff|ff3d81|ffb703/i);
  });

  it('paints the brand background with the brand font and escapes the words', () => {
    const html = buildSceneHtml(
      scene({ words: { headline: '<b>Hi</b> & "you"', body: '<i>x</i>' }, fontFamily: 'Inter"; x' })
    );
    expect(html).toContain('background: #ff5500; }');
    expect(html).toContain('"Inter x"');
    expect(html).toContain('&lt;b&gt;Hi&lt;/b&gt;');
    expect(html).toContain('&amp;');
    expect(html).toContain('&quot;you&quot;');
    expect(html).not.toMatch(/<b>|<i>/);
  });

  it('reveals the headline word by word on a stagger', () => {
    const html = buildSceneHtml(scene());
    const delays = [
      ...html.matchAll(/class="w[^"]*" style="animation: word-up [\d.]+s cubic-bezier\([^)]*\) ([\d.]+)s/g),
    ].map(m => Number(m[1]));
    expect(delays).toHaveLength(4);
    expect(delays).toEqual([...delays].sort((a, b) => a - b));
    expect(new Set(delays).size).toBe(4);
  });

  it('keeps a model number in the headline when the stat comes from the body', () => {
    const html = buildSceneHtml(
      scene({ template: 'stat-count', words: { headline: 'Meet Studio 15Pro', body: '15 minutes saved' } })
    );
    expect(html).toMatch(/<h1[^>]*>Meet Studio 15Pro<\/h1>/);
    expect(
      buildSceneHtml(scene({ template: 'stat-count', words: { headline: 'Studio 15Pro saves 15 minutes' } }))
    ).toMatch(/<h1[^>]*>Studio 15Pro saves minutes<\/h1>/);
  });

  it.each([3, 4, 6, 10])('finishes every entrance by the snapshot and exits after it, at %ss', seconds => {
    for (const template of SCENE_TEMPLATES) {
      const html = buildSceneHtml(scene({ template, words: sampleWords[template], durationSeconds: seconds }));
      const runs = [
        ...html.matchAll(/animation: ([\w-]+) ([\d.]+)s (?:cubic-bezier\([^)]*\)|linear) ([\d.]+)s 1 \w+/g),
      ];
      expect(runs.length).toBeGreaterThan(4);
      for (const [, name, dur, delay] of runs) {
        if (name === 'scene-out') {
          expect(Number(delay)).toBeGreaterThanOrEqual(seconds * SCENE_SNAPSHOT_FRACTION);
          expect(Number(delay) + Number(dur)).toBeLessThanOrEqual(seconds);
        } else if (!/^(drift-|slow-push|window-grow|ui-focus)/.test(name)) {
          expect(Number(delay) + Number(dur)).toBeLessThanOrEqual(seconds * SCENE_SNAPSHOT_FRACTION + 1e-6);
        }
      }
    }
  });

  it('puts the brand logo on the end card, else a monogram', () => {
    expect(buildSceneHtml(scene({ template: 'end-card', logoFile: 'logo.png' }))).toContain(
      '<img class="mark" src="logo.png"'
    );
    expect(buildSceneHtml(scene({ template: 'end-card' }))).toContain('class="mark mono"');
    expect(buildSceneHtml(scene({ logoFile: 'logo.png' }))).toContain('class="corner-logo" src="logo.png"');
  });

  it.each([
    [1920, 1080],
    [1080, 1920],
    [1080, 1080],
  ])('frames the product screen in an app window with motion at %sx%s', (width, height) => {
    const html = buildSceneHtml(
      scene({
        template: 'product-screen',
        words: sampleWords['product-screen'],
        screenFile: 'screen.png',
        size: { width, height },
      })
    );
    expect(html).toContain('data-layout="product-screen"');
    expect(html).toMatch(
      /<div class="viewport"><img src="screen\.png" alt="" style="[^"]*animation: ui-focus 4s linear 0s/
    );
    expect(html).toMatch(/class="device" style="animation: device-in /);
    expect(html).toContain(`showcase ${width > height ? 'row' : 'col'}`);
    expect(html).toMatch(/<h1 class="headline"/);
    const [, w, h] = /class="device-wrap" style="width: (\d+)px; height: (\d+)px;/.exec(html) ?? [];
    expect(Number(w)).toBeLessThanOrEqual(width * 0.92 + 1);
    expect(Number(h)).toBeLessThanOrEqual(height * 0.74 + 1);
    expect(html).not.toMatch(/<script|https?:|infinite|url\(/);
  });

  it.each([
    [1920, 1080, 2850, 1852],
    [1080, 1920, 2850, 1852],
    [1080, 1920, 1200, 1000],
    [1080, 1080, 1440, 900],
  ])('at %sx%s shows a whole %sx%s screenshot, then moves in until its text is readable', (width, height, sw, sh) => {
    const html = buildSceneHtml(
      scene({
        template: 'product-screen',
        words: sampleWords['product-screen'],
        screenSize: { width: sw, height: sh },
        size: { width, height },
      })
    );
    const box = 'left: [\\d.-]+px; top: [\\d.-]+px; width: ([\\d.]+)px; height: ([\\d.]+)px;';
    const [, w, h] = new RegExp(`window-grow \\{ 0%, 34% \\{ ${box}`).exec(html)!.map(Number);
    // Less the 3 px borders and 39 px title bar.
    expect((w! - 6) / (h! - 45)).toBeCloseTo(sw / sh, 1);
    const [, scale] = /56%, 100% \{ transform: translate\([^)]*\) scale\(([\d.]+)\)/.exec(html)!.map(Number);
    const [, imageWidth] = /class="viewport"><img [^>]*style="width: (\d+)px/.exec(html)!.map(Number);
    const cssWidth = sw >= 2000 ? sw / 2 : sw;
    // 14 px interface text drawn at 22 px or more.
    expect((14 * scale! * imageWidth!) / cssWidth).toBeGreaterThanOrEqual(22);
  });

  it.each([
    [1080, 1920, 720, 1280],
    [1080, 1920, 1440, 2560],
    [1080, 1350, 1440, 1800],
    [1080, 1080, 1440, 1440],
    [1920, 1080, 2560, 1440],
  ])('at %sx%s moves in on a %sx%s capture of the project page by its real layout width', (width, height, sw, sh) => {
    const html = buildSceneHtml(
      scene({
        template: 'product-screen',
        words: sampleWords['product-screen'],
        screenSize: { width: sw, height: sh },
        screenIsPage: true,
        size: { width, height },
      })
    );
    const [, scale] = /56%, 100% \{ transform: translate\([^)]*\) scale\(([\d.]+)\)/.exec(html)!.map(Number);
    const [, imageWidth] = /class="viewport"><img [^>]*style="width: (\d+)px/.exec(html)!.map(Number);
    const text = (14 * scale! * imageWidth!) / ((width * 2) / 3);
    expect(text).toBeGreaterThanOrEqual(22);
    expect(text).toBeLessThan(28);
  });

  it('shrinks long copy to stay clear of the logo above it in a wide frame', () => {
    const heading = (headline: string, logoFile?: string) => {
      const html = buildSceneHtml(
        scene({ template: 'product-screen', words: { headline, body: headline }, ...(logoFile && { logoFile }) })
      );
      return Number(/<h1 class="headline" style="font-size: (\d+)px/.exec(html)![1]);
    };
    const long = 'Plan every hike in one place '.repeat(9).trim();
    expect(heading(long, 'logo.png')).toBeLessThan(heading(long));
    expect(heading('Plan every hike', 'logo.png')).toBe(heading('Plan every hike'));
  });

  it('crops rather than stretches a screenshot whose size could not be read', () => {
    const html = buildSceneHtml(scene({ template: 'product-screen', words: sampleWords['product-screen'] }));
    expect(html).toMatch(/\.viewport img \{[^}]*object-fit: cover; object-position: top left;/);
  });

  it('gives the product most of a wide frame', () => {
    const html = buildSceneHtml(
      scene({
        template: 'product-screen',
        words: sampleWords['product-screen'],
        screenSize: { width: 2850, height: 1852 },
      })
    );
    const [, w] = /class="device-wrap" style="width: (\d+)px/.exec(html)!.map(Number);
    expect(w!).toBeGreaterThan(1920 * 0.62);
  });

  it('escapes the screen file name and falls back to plain text without one', () => {
    expect(buildSceneHtml(scene({ template: 'product-screen', screenFile: 'a"b.png' }))).toContain(
      'src="a&quot;b.png"'
    );
    expect(sceneLayout({ template: 'product-screen', words })).toBe('statement');
  });

  it('falls back to the headline when the words do not fit the template', () => {
    expect(sceneLayout({ template: 'stat-count', words: { headline: 'No numbers here' } })).toBe('kinetic-headline');
    expect(sceneLayout({ template: 'problem-solution', words: { headline: 'Alone' } })).toBe('kinetic-headline');
    expect(sceneLayout({ template: 'problem-solution', words: { headline: 'Meet Acme', body: 'It works' } })).toBe(
      'kinetic-headline'
    );
  });

  it('animates a foreign key frame whole, under a text layer', () => {
    const html = buildSceneHtml(scene({ imageFile: 'keyframe.jpg' }));
    expect(html).toContain('data-layout="image-overlay"');
    expect(html).toContain('src="keyframe.jpg"');
    expect(html).toContain('object-fit: contain');
    expect(html).toContain('@keyframes slow-push { from { transform: scale(1); } to { transform: scale(1.04); } }');
    expect(html).toMatch(/class="w[^"]*" style="animation: word-up/);
    const bare = buildSceneHtml(scene({ imageFile: 'keyframe.jpg', words: { headline: '' } }));
    expect(bare).not.toContain('class="headline"');
    expect(bare).toContain('src="keyframe.jpg"');
  });

  it('strikes the before and resolves to the after of a contrast', () => {
    const html = buildSceneHtml(scene({ template: 'problem-solution', words: sampleWords['problem-solution'] }));
    expect(html).toMatch(/class="struck"[^>]*>slow checkout</);
    expect(html).toMatch(/<h2 style="[^"]*">one tap pay<\/h2>/);
  });

  it.each([
    [1080, 1080],
    [1920, 1080],
    [1080, 1920],
  ])('shrinks long contrast copy to fit its panel at %sx%s', (width, height) => {
    const before =
      'Before: your team copies numbers between six spreadsheets every Monday, chases three managers for sign-off over email, rebuilds the same pivot table by hand, and still ships a weekly report that is out of date before anyone opens it in the meeting.';
    const after =
      'After: one live dashboard updates itself, flags the numbers that moved, and sends the report before the meeting starts.';
    const words = { headline: 'Reporting', body: `${before} ${after}` };
    const html = buildSceneHtml(scene({ template: 'problem-solution', words, size: { width, height } }));
    expect(html).toContain('data-layout="problem-solution"');
    const sizes = [...html.matchAll(/<h2 (?:class="struck" )?style="font-size: (\d+)px">([^<]*)/g)].map(m => ({
      size: Number(m[1]),
      text: m[2],
    }));
    expect(sizes).toHaveLength(2);
    const s = Math.min(width, height);
    const safeW = width * 0.86;
    const safeH = height * 0.71;
    const between = s * 0.09 + 2 * s * 0.035;
    const pad = s * 0.05;
    const box =
      height > width
        ? { w: safeW - 2 * pad, h: (safeH - between) / 2 - 2 * pad }
        : { w: (safeW - between) / 2 - 2 * pad, h: safeH - 2 * pad };
    for (const { size, text } of sizes) {
      const perLine = Math.floor(box.w / (size * 0.6));
      const lines = Math.ceil((text.length * 1.15) / perLine);
      expect(lines * size * 1.08).toBeLessThanOrEqual(box.h);
    }
  });
});
