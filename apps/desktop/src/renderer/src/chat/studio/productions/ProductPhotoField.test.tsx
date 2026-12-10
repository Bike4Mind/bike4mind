// @vitest-environment jsdom
import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { CssVarsProvider } from '@mui/joy/styles';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ProductionsApi, ProductionsResult } from '@shared/productions';
import { ProductPhotoField } from './ProductPhotoField';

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

const PHOTO = 'e'.repeat(24);
const ok = <T,>(value: T): ProductionsResult<T> => ({ ok: true, value });
type Api = Pick<ProductionsApi, 'libraryImages' | 'image' | 'uploadImage'>;

let root: Root | null = null;
let host: HTMLElement | null = null;
afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
});

function Field({ api, initial }: { api: Api; initial: string | null }) {
  const [fileId, setFileId] = useState(initial);
  return (
    <ProductPhotoField
      api={api}
      fileId={fileId}
      label="Product photo"
      thumbSize={48}
      pickLabels={{ empty: 'Choose', set: 'Replace' }}
      onChange={photo => setFileId(photo?.id ?? null)}
      testIds={{ thumb: 'photo', pick: 'pick-btn', upload: 'upload-btn', progress: 'progress', error: 'error' }}
    />
  );
}

async function render(api: Api, initial: string | null) {
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  await act(async () =>
    root!.render(
      <CssVarsProvider>
        <Field api={api} initial={initial} />
      </CssVarsProvider>
    )
  );
}

const el = (testId: string) => document.querySelector<HTMLElement>(`[data-testid="${testId}"]`);
const click = async (testId: string) => act(async () => el(testId)!.click());

const makeApi = (uploadImage: Api['uploadImage']): Api => ({
  libraryImages: vi.fn(async () => ok([])),
  image: vi.fn(async () => ok(null)),
  uploadImage,
});

describe('ProductPhotoField', () => {
  it('labels the upload as a replacement once a photo is set', async () => {
    await render(makeApi(vi.fn(async () => ok({ fileId: PHOTO, name: 'shoe.png' }))), null);
    expect(el('upload-btn')?.textContent).toBe('Upload from this computer');
    await click('upload-btn');
    expect(el('photo')).not.toBeNull();
    expect(el('upload-btn')?.textContent).toBe('Upload a replacement');
    expect(el('pick-btn')?.textContent).toBe('Replace');
  });

  it('clears a stale upload error when the photo is removed', async () => {
    await render(
      makeApi(vi.fn(async () => ({ ok: false as const, error: { kind: 'failed' as const, message: 'Nope' } }))),
      PHOTO
    );
    await click('upload-btn');
    expect(el('error')?.textContent).toBe('Nope');
    await click('photo-remove-btn');
    expect(el('photo')).toBeNull();
    expect(el('error')).toBeNull();
  });
});
