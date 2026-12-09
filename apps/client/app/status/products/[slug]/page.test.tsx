// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { ReactElement } from 'react';

const mocks = vi.hoisted(() => ({
  notFound: vi.fn(() => {
    throw new Error('NEXT_NOT_FOUND');
  }),
  readProductPreview: vi.fn(),
}));

vi.mock('next/navigation', () => ({ notFound: mocks.notFound }));
vi.mock('../../../[[...slug]]/SpaShell', () => ({ SpaShell: () => null }));
vi.mock('@server/status/productPreview', () => ({ readProductPreview: mocks.readProductPreview }));

import { SpaShell } from '../../../[[...slug]]/SpaShell';
import Page, { generateMetadata, revalidate } from './page';

const params = (slug: string) => ({ params: Promise.resolve({ slug }) });

describe('status product page', () => {
  beforeEach(() => {
    mocks.notFound.mockClear();
    mocks.readProductPreview.mockReset();
  });

  it('renders the SPA, which draws the product', async () => {
    const element = (await Page(params('example-app'))) as ReactElement;
    expect(element.type).toBe(SpaShell);
    expect(mocks.notFound).not.toHaveBeenCalled();
  });

  it('404s an asset-shaped slug instead of serving the HTML shell', async () => {
    await expect(Page(params('chunk.js'))).rejects.toThrow('NEXT_NOT_FOUND');
  });

  it('puts "<name> status" in the link-preview tags', async () => {
    mocks.readProductPreview.mockResolvedValue({
      file: {
        generatedAt: new Date().toISOString(),
        product: { slug: 'example-app', name: 'Example App', state: 'operational', dependsOn: [], sites: [] },
      },
      page: { title: 'Example Status', appUrl: 'https://app.example.com' },
      componentNames: new Map(),
    });
    const meta = await generateMetadata(params('example-app'));
    expect(mocks.readProductPreview).toHaveBeenCalledWith('example-app');
    expect(meta.openGraph).toMatchObject({ title: 'Example App status' });
    expect(meta.twitter).toMatchObject({ title: 'Example App status' });
  });

  it('adds nothing when the product is not public', async () => {
    mocks.readProductPreview.mockResolvedValue(null);
    expect(await generateMetadata(params('example-app'))).toEqual({});
  });

  it('still renders without preview tags when the preview read throws', async () => {
    mocks.readProductPreview.mockRejectedValue(new Error('config unavailable'));
    expect(await generateMetadata(params('example-app'))).toEqual({});
  });

  it('refreshes the cached page at the product file cadence', () => {
    expect(revalidate).toBe(60);
  });
});
