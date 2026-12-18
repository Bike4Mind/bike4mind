import { describe, expect, it } from 'vitest';
import { hrefFor, routeFor } from './route';

describe('routeFor', () => {
  it('maps the overview, history and incident paths', () => {
    expect(routeFor('/')).toEqual({ name: 'overview' });
    expect(routeFor('/index.html')).toEqual({ name: 'overview' });
    expect(routeFor('/history/')).toEqual({ name: 'history' });
    expect(routeFor('/incidents/abcdefghij')).toEqual({ name: 'incident', id: 'abcdefghij' });
  });

  it('answers not-found for anything else, including a malformed escape', () => {
    expect(routeFor('/nope')).toEqual({ name: 'not-found' });
    expect(routeFor('/incidents/a/b')).toEqual({ name: 'not-found' });
    expect(routeFor('/products/example-app')).toEqual({ name: 'product', slug: 'example-app' });
    expect(routeFor('/products/example-app/')).toEqual({ name: 'product', slug: 'example-app' });
    expect(routeFor('/products/a/b')).toEqual({ name: 'not-found' });
    expect(routeFor('/products/%E0%A4%A')).toEqual({ name: 'not-found' });
    expect(routeFor('/incidents/%E0%A4%A')).toEqual({ name: 'not-found' });
  });

  it('round-trips every route through hrefFor', () => {
    for (const route of [
      { name: 'overview' },
      { name: 'history' },
      { name: 'incident', id: 'abcdefghij' },
      { name: 'product', slug: 'example-app' },
    ] as const) {
      expect(routeFor(hrefFor(route))).toEqual(route);
    }
  });
});
