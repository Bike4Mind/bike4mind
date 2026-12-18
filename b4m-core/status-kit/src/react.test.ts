import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { StatusBadge, type StatusBadgeProps } from './react';

const SITE = 'https://status.example.com';
const render = (props: StatusBadgeProps) => renderToStaticMarkup(createElement(StatusBadge, props));

describe('StatusBadge', () => {
  it('renders the badge image linked to the product page', () => {
    expect(render({ product: 'example-app', statusPage: SITE, name: 'Example App', className: 'badge' })).toContain(
      `<a href="${SITE}/products/example-app" class="badge">` +
        `<img src="${SITE}/data/v1/ecosystem/badges/example-app.svg" alt="Example App status" decoding="async"/></a>`
    );
  });

  it('renders the bare image when not linked, with the slug as its name', () => {
    expect(render({ product: 'example-app', statusPage: SITE, link: false, className: 'badge' })).toContain(
      `<img src="${SITE}/data/v1/ecosystem/badges/example-app.svg" alt="example-app status" decoding="async" class="badge"/>`
    );
  });

  it('refuses a status page that is not a bare https origin', () => {
    expect(() => render({ product: 'example-app', statusPage: 'http://status.example.com' })).toThrow(TypeError);
  });
});
