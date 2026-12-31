import { describe, expect, it } from 'vitest';
import { PRODUCTION_TEMPLATE_IDS } from '@shared/productionTemplates';
import { getDirectLook } from '../looks';
import { showsProduct } from './productShown';

const scene = (html: string) => ({ html, css: '', script: '' });
const picture = (path: string, attributes = '') => {
  const name = path.split('/').at(-1)!;
  return showsProduct(scene(`<div${attributes}><img src="assets/${name}" alt=""></div>`), [{ path, name }]);
};

describe('showsProduct', () => {
  it.each(PRODUCTION_TEMPLATE_IDS)('accepts the worked scene of the %s look', id => {
    expect(showsProduct(getDirectLook(id).example.scene, [])).toBe(true);
  });

  it('accepts an interface rebuilt in markup without any marking', () => {
    const html =
      '<div><span>Dial</span><span>Not chosen</span><span>Hands</span><button>Continue to checkout</button></div>';
    expect(showsProduct(scene(html), [])).toBe(true);
  });

  it('accepts one real control blown up when it is marked', () => {
    expect(showsProduct(scene('<div data-product="Pay button">Pay now</div>'), [])).toBe(true);
  });

  it('refuses words and decoration, however they are marked', () => {
    const words = '<div class="words"><span>Made</span><span>by</span><span>hand</span><span>today</span></div>';
    expect(showsProduct(scene(`<div class="desk"></div>${words}<div class="tape"></div>`), [])).toBe(false);
    expect(showsProduct(scene('<h1 data-product="Name">Built for you</h1>'), [])).toBe(false);
    expect(showsProduct(scene('<div>Built for you</div>'), [])).toBe(false);
  });

  it('counts screenshots and art, but not logos or unmarked icons', () => {
    expect(picture('docs/editor.png')).toBe(true);
    expect(picture(`product-images/${'a'.repeat(24)}.png`)).toBe(true);
    expect(picture(`product-images/logo-${'a'.repeat(24)}.png`)).toBe(false);
    expect(picture('public/brand/acme-mark.svg', ' data-product="Logo"')).toBe(false);
    expect(picture('public/globe.svg')).toBe(false);
    expect(picture('art/map.svg', ' data-product="Trail map"')).toBe(true);
  });

  it('ignores an asset that is sent but not used', () => {
    expect(showsProduct(scene('<div>Hello</div>'), [{ path: 'docs/editor.png', name: 'editor.png' }])).toBe(false);
  });
});
