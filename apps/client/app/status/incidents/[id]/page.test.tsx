// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { ReactElement } from 'react';

const mocks = vi.hoisted(() => ({
  notFound: vi.fn(() => {
    throw new Error('NEXT_NOT_FOUND');
  }),
  readIncidentPreview: vi.fn(),
}));

vi.mock('next/navigation', () => ({ notFound: mocks.notFound }));
vi.mock('../../../[[...slug]]/SpaShell', () => ({ SpaShell: () => null }));
vi.mock('@server/status/incidentPreview', () => ({ readIncidentPreview: mocks.readIncidentPreview }));

import { SpaShell } from '../../../[[...slug]]/SpaShell';
import Page, { generateMetadata, revalidate } from './page';

const params = (id: string) => ({ params: Promise.resolve({ id }) });

describe('status incident permalink page', () => {
  beforeEach(() => {
    mocks.notFound.mockClear();
    mocks.readIncidentPreview.mockReset();
  });

  it('renders the SPA, which draws the incident', async () => {
    const element = (await Page(params('k3v9q2m7xa'))) as ReactElement;
    expect(element.type).toBe(SpaShell);
    expect(mocks.notFound).not.toHaveBeenCalled();
  });

  it('404s an asset-shaped id instead of serving the HTML shell', async () => {
    await expect(Page(params('chunk.js'))).rejects.toThrow('NEXT_NOT_FOUND');
  });

  it('puts the incident title in the link-preview tags', async () => {
    mocks.readIncidentPreview.mockResolvedValue({
      incident: {
        id: 'k3v9q2m7xa',
        kind: 'incident',
        title: 'Chat responses are slow',
        status: 'identified',
        impact: 'major',
        components: [],
        updates: [],
      },
      page: { title: 'Example Status', appUrl: 'https://app.example.com' },
      componentNames: new Map(),
    });
    const meta = await generateMetadata(params('k3v9q2m7xa'));
    expect(mocks.readIncidentPreview).toHaveBeenCalledWith('k3v9q2m7xa');
    expect(meta.openGraph).toMatchObject({ title: 'Chat responses are slow' });
    expect(meta.twitter).toMatchObject({ title: 'Chat responses are slow' });
  });

  it('adds nothing when the incident is not public', async () => {
    mocks.readIncidentPreview.mockResolvedValue(null);
    expect(await generateMetadata(params('k3v9q2m7xa'))).toEqual({});
  });

  it('still renders without preview tags when the preview read throws', async () => {
    mocks.readIncidentPreview.mockRejectedValue(new Error('config unavailable'));
    expect(await generateMetadata(params('k3v9q2m7xa'))).toEqual({});
  });

  it('refreshes the cached page at the incident file cadence', () => {
    expect(revalidate).toBe(60);
  });
});
