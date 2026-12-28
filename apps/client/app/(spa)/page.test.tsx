import { describe, it, expect, vi } from 'vitest';
import type { ReactElement } from 'react';

vi.mock('./SpaShell', () => ({
  SpaShell: () => null,
}));

import { SpaShell } from './SpaShell';
import Page from './page';

describe('app shell page', () => {
  it('renders the SPA router', () => {
    const element = Page() as ReactElement;
    expect(element.type).toBe(SpaShell);
  });
});
