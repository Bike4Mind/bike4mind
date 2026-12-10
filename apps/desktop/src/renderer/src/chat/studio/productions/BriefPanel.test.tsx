// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { CssVarsProvider } from '@mui/joy/styles';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProductionDetail, ProductionsApi, ProductionsResult } from '@shared/productions';
import { BriefPanel } from './BriefPanel';

window.matchMedia ??= ((query: string) => ({
  matches: false,
  media: query,
  onchange: null,
  addListener: () => {},
  removeListener: () => {},
  addEventListener: () => {},
  removeEventListener: () => {},
  dispatchEvent: () => false,
})) as typeof window.matchMedia;

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const ID = 'a'.repeat(24);
const PHOTO = 'e'.repeat(24);
const ok = <T,>(value: T): ProductionsResult<T> => ({ ok: true, value });
const detail = { id: ID, template: 'ad_campaign', brief: {} } as unknown as ProductionDetail;

type Api = Pick<ProductionsApi, 'updateBrief' | 'libraryImages' | 'image' | 'uploadImage'>;

let root: Root | null = null;
let host: HTMLElement | null = null;

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
  vi.useRealTimers();
});

function makeApi(upload: Api['uploadImage']): Api {
  return {
    updateBrief: vi.fn(async ({ brief }) => ok({ ...detail, brief })),
    libraryImages: vi.fn(async () => ok([])),
    image: vi.fn(async () => ok(null)),
    uploadImage: upload,
  };
}

async function render(api: Api) {
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  await act(async () =>
    root!.render(
      <CssVarsProvider>
        <BriefPanel api={api} detail={detail} onSaved={() => {}} />
      </CssVarsProvider>
    )
  );
}

const el = (testId: string) => document.querySelector<HTMLElement>(`[data-testid="${testId}"]`);

describe('BriefPanel product photo upload', () => {
  it('uploads from this computer and saves the file as the product photo', async () => {
    const api = makeApi(vi.fn(async () => ok({ fileId: PHOTO, name: 'shoe.png' })));
    await render(api);
    expect(el('production-brief-product-photo-btn')).not.toBeNull();
    await act(async () => el('brief-product-photo-upload-btn')!.click());
    await act(async () => vi.advanceTimersByTimeAsync(2000));
    expect(api.uploadImage).toHaveBeenCalledTimes(1);
    expect(api.updateBrief).toHaveBeenCalledWith({ id: ID, brief: { productFileId: PHOTO } });
    expect(el('brief-product-photo-upload-error')).toBeNull();
  });

  it('shows progress while uploading', async () => {
    let finish: (value: ProductionsResult<null>) => void = () => {};
    const api = makeApi(vi.fn(() => new Promise<ProductionsResult<null>>(resolve => (finish = resolve))));
    await render(api);
    await act(async () => el('brief-product-photo-upload-btn')!.click());
    expect(el('brief-product-photo-upload-progress')).not.toBeNull();
    await act(async () => finish(ok(null)));
    expect(el('brief-product-photo-upload-progress')).toBeNull();
    expect(api.updateBrief).not.toHaveBeenCalled();
  });

  it('shows the error when the upload fails and keeps the brief', async () => {
    const api = makeApi(
      vi.fn(async () => ({
        ok: false as const,
        error: { kind: 'failed' as const, message: 'Choose a PNG, JPEG, or WebP image.' },
      }))
    );
    await render(api);
    await act(async () => el('brief-product-photo-upload-btn')!.click());
    await act(async () => vi.advanceTimersByTimeAsync(2000));
    expect(el('brief-product-photo-upload-error')?.textContent).toBe('Choose a PNG, JPEG, or WebP image.');
    expect(api.updateBrief).not.toHaveBeenCalled();
  });

  it('hides the upload action when the bridge has no upload', async () => {
    await render(makeApi(undefined));
    expect(el('brief-product-photo-upload-btn')).toBeNull();
  });
});
