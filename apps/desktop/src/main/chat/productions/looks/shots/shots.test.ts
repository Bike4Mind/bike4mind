import { describe, expect, it } from 'vitest';
import { PRODUCTION_TEMPLATE_IDS, type ProductionTemplateId } from '@shared/productionTemplates';
import { sceneProblems } from '../../localGeneration/authoredScene';
import { showsProduct } from '../../localGeneration/productShown';
import { getDirectLook, getTemplateShots, layoutGuide, lookMaterial } from '..';
import { composeShot, evenLines } from './compose';
import { NEEDS_PRODUCT, readFill, readTheme } from './fill';
import type { ShotLayout, ShotRole } from './types';

const picture = { image: 'docs/editor.png', label: 'Editor' };
const screen = {
  screen: 'Chat',
  blocks: [
    { type: 'bar', text: 'Chat' },
    { type: 'field', text: 'Make it <shorter>' },
    { type: 'button', text: 'Send', tap: true },
    { type: 'reply', text: 'Done', late: true },
  ],
};
const { layouts } = getTemplateShots('app-launch');
const read = (fields: Record<string, unknown>, role: ShotRole = 'middle') =>
  readFill({ layout: 'live-screen', headline: 'Ask once', visuals: [screen], ...fields }, layouts, role);

const cases = PRODUCTION_TEMPLATE_IDS.flatMap(id =>
  getTemplateShots(id).layouts.map((layout): [ProductionTemplateId, string, ShotLayout] => [id, layout.id, layout])
);

function compose(id: ProductionTemplateId, layout: ShotLayout, visual: Record<string, unknown>, count: number) {
  const dress = getTemplateShots(id);
  const fields = {
    layout: layout.id,
    headline: 'Plan the week together',
    line: 'Everyone sees it',
    cta: 'Try it today',
    url: 'example.com',
    logo: 'public/logo.png',
    visuals: Array.from({ length: count }, () => visual),
  };
  const { fill, problems } = readFill(fields, dress.layouts, layout.role);
  if (!fill) throw new Error(problems.join(' '));
  return composeShot(dress, layout, fill, { colors: ['#0b6bcb'], first: false });
}

describe('template layouts', () => {
  it.each(PRODUCTION_TEMPLATE_IDS)('%s covers an opening, several middles and a closing', id => {
    const roles = getTemplateShots(id).layouts.map(({ role }) => role);
    expect(roles).toContain('opening');
    expect(roles).toContain('closing');
    expect(roles.filter(role => role === 'middle').length).toBeGreaterThanOrEqual(3);
    expect(new Set(getTemplateShots(id).layouts.map(layout => layout.id)).size).toBe(roles.length);
  });

  it.each(cases)('%s %s passes the scene rules and shows the product', (id, _name, layout) => {
    const look = getDirectLook(id).build(['#0b6bcb'], { width: 1080, height: 1920, seconds: 4 });
    for (const visual of layout.imagesOnly ? [picture] : [picture, screen]) {
      for (const count of layout.visuals) {
        const { scene, assets } = compose(id, layout, visual, count);
        expect(
          sceneProblems(
            scene,
            assets.map(({ name }) => name),
            '',
            look
          )
        ).toEqual([]);
        if (count) expect(showsProduct(scene, assets)).toBe(true);
        const shown = new Set(Array.from(scene.html.matchAll(/src="assets\/([^"]+)"/g), ([, name]) => name));
        expect(assets.map(({ name }) => name).sort()).toEqual([...shown].sort());
        const logo = assets.find(({ path }) => path === 'public/logo.png');
        const logoSrc = /<div class="logo"[^>]*><img src="assets\/([^"]+)"/.exec(scene.html)?.[1];
        expect(logo?.name).toBe(logoSrc);
        if (layout.role === 'closing' || (layout.role === 'opening' && !count)) expect(logo).toBeDefined();
      }
    }
  });

  it('lists every layout in a guide far shorter than the writing guide', () => {
    for (const id of PRODUCTION_TEMPLATE_IDS) {
      const guide = layoutGuide(id);
      for (const layout of getTemplateShots(id).layouts) expect(guide).toContain(`- ${layout.id} (`);
      expect(guide.length).toBeLessThan(lookMaterial(getDirectLook(id)).length / 2);
      expect(guide).not.toMatch(/\blooks?\b/);
    }
  });
});

describe('reading a fill', () => {
  it('requires nonblank headlines, screen names and block text', () => {
    const result = read({
      headline: ' \t ',
      visuals: [{ ...screen, screen: ' ', blocks: [{ type: 'bar', text: ' ' }, ...screen.blocks.slice(1)] }],
    });
    expect(result.fill).toBeUndefined();
    expect(result.problems).toEqual([
      'headline is missing.',
      'visuals[0].screen is missing.',
      'visuals[0].blocks[0].text is missing.',
    ]);
  });
  it('refuses a middle shot without the product, but not an end shot', () => {
    expect(read({ visuals: [] }).problems).toContain(NEEDS_PRODUCT);
    expect(read({ visuals: undefined }).problems).toContain(NEEDS_PRODUCT);
    expect(read({ layout: 'sign-off', visuals: [] }).problems.join()).toContain(NEEDS_PRODUCT);
    expect(read({ layout: 'sign-off', visuals: [] }, 'closing').problems).toEqual([]);
  });

  it('does not take a logo for the product', () => {
    expect(read({ visuals: [{ image: 'public/logo.png' }] }).problems.join()).toMatch(/is a logo/);
  });

  it.each([
    ['a long headline', { headline: 'one two three four five six seven eight nine' }, /headline has 9 words/],
    ['an unknown layout', { layout: 'nope' }, /layout must be one of launch/],
    ['too many visuals', { visuals: [screen, screen] }, /takes 1 visuals, and 2/],
    ['a rebuilt screen in a picture layout', { layout: 'close-up' }, /takes only pictures/],
    ['two kinds in one visual', { visuals: [{ ...screen, image: 'a.png' }] }, /exactly one of/],
    ['a web address with its scheme', { url: 'https://example.com' }, /without its scheme/],
    ['a focus outside the picture', { visuals: [{ image: 'a.png', focus: { x: 140, y: 5 } }] }, /0 to 100/],
    [
      'a script in a fragment',
      { visuals: [{ screen: 'Cart', html: '<script>x</script>' }] },
      /<script> is not allowed/,
    ],
    ['unbalanced styles', { visuals: [{ screen: 'Cart', html: '<b>Cart</b>', css: '} #scene {' }] }, /braces/],
  ])('refuses %s', (_what, fields, message) => {
    const { fill, problems } = read(fields);
    expect(fill).toBeUndefined();
    expect(problems.join(' ')).toMatch(message);
  });

  it('reads interface colours only as hex', () => {
    expect(readTheme({ background: 'red', text: '#111111', accent: '#222222' }).problem).toMatch(/#RRGGBB/);
    expect(readTheme(undefined)).toEqual({});
  });
});

describe('composing', () => {
  const layout = layouts.find(({ id }) => id === 'live-screen')!;

  it('escapes words and marks what is pressed', () => {
    const { html } = compose('app-launch', layout, screen, 1).scene;
    expect(html).toContain('Make it &lt;shorter&gt;');
    expect(html).toMatch(/class="b button" data-tap data-keep/);
    expect(html).toContain('class="b reply late" data-keep');
    expect(html).toContain('data-product="Chat"');
  });

  it('keeps the classes of a fragment apart from the template', () => {
    const visual = { screen: 'Cart', html: '<div class="row tap">Pay</div>', css: '.row { opacity: .5; }' };
    const { html, css } = compose('app-launch', layout, visual, 1).scene;
    expect(html).toContain('class="f-row f-tap" data-tap');
    expect(css).toContain('#v0 .fragment {\n.f-row { opacity: .5; }');
  });

  it('copies a picture used twice once', () => {
    const pair = layouts.find(({ id }) => id === 'side-by-side')!;
    expect(compose('app-launch', pair, picture, 2).assets).toEqual([{ path: 'docs/editor.png', name: 'p0.png' }]);
  });

  it('breaks a headline into even lines', () => {
    expect(evenLines('All your AI work in one place')).toEqual(['All your AI work', 'in one place']);
    expect(evenLines('Go')).toEqual(['Go']);
  });
});
