// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { CssVarsProvider } from '@mui/joy/styles';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AccountSelection, BillingAccount } from '@shared/account';
import { RENDERED_FRAMES_LABEL, type DirectLocalSteps } from '@shared/directSteps';
import type {
  ProductionContextAdded,
  ProductionDirectApi,
  ProductionDirectState,
  ProductionsApi,
  ProductionsResult,
} from '@shared/productions';
import { DirectButton, useDirectLauncher, withProjectBrief, type OnDirected } from './DirectButton';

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

const state = (overrides: Partial<ProductionDirectState> = {}): ProductionDirectState => ({
  session: null,
  brief: '',
  template: 'ad_campaign',
  durationMs: 15_000,
  steps: {},
  pricing: { imageCredits: 10, videoModelIds: null, musicModelIds: null },
  ...overrides,
});

const added = (overrides: Partial<ProductionContextAdded> = {}): ProductionContextAdded => ({
  files: [{ fileId: PHOTO, name: 'shoe.png', image: true }],
  folder: null,
  skipped: [],
  ...overrides,
});

const library: Library = {
  image: vi.fn(async () => ok(null)),
  addContext: vi.fn(async () => ok(added())),
  clearLinkedFolder: vi.fn(async () => ok(null)),
  linkedFolder: vi.fn(async () => ok(null)),
};

let root: Root | null = null;
let host: HTMLElement | null = null;

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
});

function api(initial: ProductionDirectState) {
  return {
    state: vi.fn(async () => ok(initial)),
    start: vi.fn(async () => ok({ sessionId: 'fresh', prompt: 'Direct this production: shoe' })),
  } satisfies ProductionDirectApi;
}

type Library = Pick<ProductionsApi, 'image' | 'addContext' | 'clearLinkedFolder' | 'linkedFolder'> &
  Partial<Pick<ProductionsApi, 'projectScan' | 'importProject'>>;

const accountSelection = (payer: BillingAccount | null): AccountSelection => ({
  accounts: payer ? [payer] : [],
  selected: payer,
  droppedOrganizationId: null,
});
const selectionWith = (payer: BillingAccount | null) => async () => accountSelection(payer);

function Harness({
  directApi,
  onDirected,
  lib = library,
  selection,
}: {
  directApi: ProductionDirectApi;
  onDirected: OnDirected;
  lib?: Library;
  selection: () => Promise<AccountSelection>;
}) {
  const launcher = useDirectLauncher({
    productionId: ID,
    onDirected,
    api: directApi,
    library: lib,
    selection,
  });
  return (
    <>
      <DirectButton launcher={launcher} />
      <button data-testid="fresh-direct-btn" onClick={() => void launcher.open({ fresh: true })} />
    </>
  );
}

async function render(
  directApi: ProductionDirectApi,
  onDirected = vi.fn(),
  lib: Library = library,
  selection = selectionWith(null)
) {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => {
    root?.render(
      <CssVarsProvider>
        <Harness directApi={directApi} onDirected={onDirected} lib={lib} selection={selection} />
      </CssVarsProvider>
    );
  });
  return onDirected;
}

const byTestId = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);

async function click(id: string) {
  await act(async () => {
    byTestId(id)?.click();
  });
}

function type(id: string, value: string) {
  const input = byTestId(id) as HTMLTextAreaElement;
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
  act(() => {
    setter?.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

const checkbox = (key: string) => byTestId(`studio-production-direct-step-${key}-checkbox`) as HTMLInputElement;

describe('DirectButton', () => {
  it('starts a directed session from the brief, steps and product photo', async () => {
    const directApi = api(state({ brief: 'Saved brief' }));
    const onDirected = await render(directApi);
    await click('studio-production-direct-btn');
    expect((byTestId('studio-production-direct-brief-input') as HTMLTextAreaElement).value).toBe('Saved brief');
    type('studio-production-direct-brief-input', 'A shoe ad');
    await click('studio-production-direct-step-music-checkbox');
    await click('studio-production-direct-context-add-btn');
    await click('studio-production-direct-submit-btn');
    expect(directApi.start).toHaveBeenCalledWith({
      id: ID,
      brief: 'A shoe ad',
      steps: { music: false },
      productFileIds: [PHOTO],
    });
    expect(onDirected).toHaveBeenCalledWith('fresh', 'Direct this production: shoe');
    expect(byTestId('studio-production-direct-dialog')).toBeNull();
  });

  it('carries the director icon on the button', async () => {
    await render(api(state()));
    expect(byTestId('studio-production-direct-btn')?.querySelector('svg')).not.toBeNull();
  });

  it('shows the steps with the always-on ones locked, and the saved choices', async () => {
    await render(api(state({ steps: { voiceover: false } })));
    await click('studio-production-direct-btn');
    for (const key of ['storyboard', 'images', 'timeline']) {
      expect(checkbox(key).checked).toBe(true);
      expect(checkbox(key).disabled).toBe(true);
    }
    for (const key of ['clips', 'music', 'soundEffects', 'captions']) expect(checkbox(key).checked).toBe(true);
    expect(checkbox('voiceover').checked).toBe(false);
  });

  it('updates the estimate as steps are toggled', async () => {
    await render(api(state()));
    await click('studio-production-direct-btn');
    const estimate = () => byTestId('studio-production-direct-estimate')?.textContent ?? '';
    const before = estimate();
    expect(before).toMatch(/^Estimated cost: about [\d,]+ credits/);
    expect(document.body.textContent).toContain('Based on about 4 shots');
    await click('studio-production-direct-step-voiceover-checkbox');
    expect(estimate()).not.toBe(before);
  });

  it('marks a step with no usable model as unavailable', async () => {
    await render(api(state({ pricing: { imageCredits: 10, videoModelIds: [], musicModelIds: null } })));
    await click('studio-production-direct-btn');
    expect(checkbox('clips').checked).toBe(false);
    expect(checkbox('clips').disabled).toBe(true);
    expect(document.body.textContent).toContain('Not available on your account');
  });

  it('names the local key-frame backend on the images row only', async () => {
    await render(api(state({ localImageBackend: 'rendered frames (HyperFrames)' })));
    await click('studio-production-direct-btn');
    const label = byTestId('studio-production-direct-images-backend');
    expect(label?.textContent).toBe('Locally: rendered frames (HyperFrames)');
    expect(document.querySelectorAll('[data-testid="studio-production-direct-images-backend"]')).toHaveLength(1);
  });

  it('shows no local backend when none is usable', async () => {
    await render(api(state({ localImageBackend: null })));
    await click('studio-production-direct-btn');
    expect(byTestId('studio-production-direct-images-backend')).toBeNull();
  });

  it('runs a step locally at no cost and sends the choice on start', async () => {
    const local = {
      images: { available: false, reason: 'No local generator for this step is installed yet.' },
      clips: { available: true },
      voiceover: { available: false, reason: 'Kokoro not installed' },
      music: { available: false },
      soundEffects: { available: false },
    };
    const pricing = { imageCredits: 10, videoModelIds: ['gemini-omni-1.1-flash'], musicModelIds: null };
    const directApi = api(state({ brief: 'A shoe ad', pricing, local, modes: { voiceover: 'local' } }));
    await render(directApi);
    await click('studio-production-direct-btn');
    const estimate = () => byTestId('studio-production-direct-estimate')?.textContent ?? '';
    const before = estimate();
    expect(byTestId('studio-production-direct-step-voiceover-local-reason')?.textContent).toBe(
      'Not available locally: Kokoro not installed'
    );
    expect((byTestId('studio-production-direct-step-voiceover-local-btn') as HTMLButtonElement).disabled).toBe(true);
    expect(byTestId('studio-production-direct-step-clips-local-btn')?.hasAttribute('data-agent-dialog-setup')).toBe(
      true
    );
    expect(byTestId('studio-production-direct-step-clips-cloud-btn')?.hasAttribute('data-agent-dialog-setup')).toBe(
      true
    );
    expect(byTestId('studio-production-direct-submit-btn')?.hasAttribute('data-agent-approval')).toBe(true);
    await click('studio-production-direct-step-clips-local-btn');
    expect(estimate()).not.toBe(before);
    expect(byTestId('studio-production-direct-local-steps')?.textContent).toContain('Animated clips');
    expect(document.body.textContent).toContain('local steps run without asking');
    await click('studio-production-direct-submit-btn');
    expect(directApi.start).toHaveBeenCalledWith({
      id: ID,
      brief: 'A shoe ad',
      steps: {},
      modes: { clips: 'local' },
      voice: 'af_heart',
    });
  });

  it('sends a non-default Kokoro voice on start when voiceover runs locally', async () => {
    const local = {
      images: { available: false },
      clips: { available: false },
      voiceover: { available: true },
      music: { available: false },
      soundEffects: { available: false },
    };
    const directApi = api(state({ brief: 'A shoe ad', local, modes: { voiceover: 'local' }, voice: 'bf_emma' }));
    await render(directApi);
    await click('studio-production-direct-btn');
    expect(byTestId('studio-production-direct-voice-select')).not.toBeNull();
    await click('studio-production-direct-submit-btn');
    expect(directApi.start).toHaveBeenCalledWith(
      expect.objectContaining({ modes: { voiceover: 'local' }, voice: 'bf_emma' })
    );
  });

  describe('the director cost', () => {
    const ALL_LOCAL = {
      images: 'local',
      clips: 'local',
      voiceover: 'local',
      music: 'local',
      soundEffects: 'local',
    } as const;
    const available = { available: true };
    const local = {
      images: available,
      clips: available,
      voiceover: available,
      music: available,
      soundEffects: available,
    };
    const director = { model: 'Claude Opus 5', local: false, holdCredits: 808 };
    const pricing = { imageCredits: 10, videoModelIds: null, musicModelIds: null, director };

    it('counts a cloud director when every step runs locally, and says it is not free', async () => {
      await render(api(state({ pricing, local, modes: ALL_LOCAL })));
      await click('studio-production-direct-btn');
      expect(byTestId('studio-production-direct-estimate')?.textContent).toBe('Estimated cost: about 808 credits');
      expect(byTestId('studio-production-direct-director-cost')?.textContent).toContain(
        'runs on Claude Opus 5 and is not free'
      );
    });

    const personal = (credits: number | null): BillingAccount => ({ id: 'u1', name: 'Me', personal: true, credits });
    const organization = (credits: number | null): BillingAccount => ({
      id: 'o1',
      name: 'Acme',
      personal: false,
      credits,
    });

    it('warns before submit when the personal balance is below the director estimate', async () => {
      await render(api(state({ pricing, local, modes: ALL_LOCAL })), vi.fn(), library, selectionWith(personal(761)));
      await click('studio-production-direct-btn');
      expect(byTestId('studio-production-direct-balance-warning')?.textContent).toContain(
        'You have 761 credits. The first director request is estimated to need 808 credits.'
      );
    });

    it('warns against the selected organization pool, not the personal balance', async () => {
      await render(
        api(state({ pricing, local, modes: ALL_LOCAL })),
        vi.fn(),
        library,
        selectionWith(organization(500))
      );
      await click('studio-production-direct-btn');
      expect(byTestId('studio-production-direct-balance-warning')?.textContent).toContain(
        'Acme has 500 credits. The first director request is estimated to need 808 credits.'
      );
    });

    it('clears the previous payer warning while reopening and refreshing the selected account', async () => {
      let finishRefresh: (selection: AccountSelection) => void = () => undefined;
      const nextSelection = new Promise<AccountSelection>(resolve => {
        finishRefresh = resolve;
      });
      const selection = vi
        .fn<() => Promise<AccountSelection>>()
        .mockResolvedValueOnce(accountSelection(organization(500)))
        .mockReturnValueOnce(nextSelection);
      await render(api(state({ pricing, local, modes: ALL_LOCAL })), vi.fn(), library, selection);
      await click('studio-production-direct-btn');
      expect(byTestId('studio-production-direct-balance-warning')?.textContent).toContain('Acme has 500 credits');

      await click('studio-production-direct-cancel-btn');
      await click('studio-production-direct-btn');
      expect(selection).toHaveBeenCalledTimes(2);
      expect(byTestId('studio-production-direct-balance-warning')).toBeNull();

      await act(async () => finishRefresh(accountSelection(personal(250))));
      expect(byTestId('studio-production-direct-balance-warning')?.textContent).toContain('You have 250 credits');
    });

    it('does not warn when the selected organization pool covers the run', async () => {
      await render(
        api(state({ pricing, local, modes: ALL_LOCAL })),
        vi.fn(),
        library,
        selectionWith(organization(5_000))
      );
      await click('studio-production-direct-btn');
      expect(byTestId('studio-production-direct-balance-warning')).toBeNull();
    });

    it('does not warn when the payer balance could not be read', async () => {
      await render(
        api(state({ pricing, local, modes: ALL_LOCAL })),
        vi.fn(),
        library,
        selectionWith(organization(null))
      );
      await click('studio-production-direct-btn');
      expect(byTestId('studio-production-direct-balance-warning')).toBeNull();
    });

    it('shows a local director at 0 with no warning', async () => {
      const localDirector = { ...pricing, director: { model: 'qwen3', local: true, holdCredits: 0 } };
      await render(
        api(state({ pricing: localDirector, local, modes: ALL_LOCAL })),
        vi.fn(),
        library,
        selectionWith(personal(0))
      );
      await click('studio-production-direct-btn');
      expect(byTestId('studio-production-direct-estimate')?.textContent).toBe('Estimated cost: about 0 credits');
      expect(byTestId('studio-production-direct-director-cost')?.textContent).toContain('on this computer (0 credits)');
      expect(byTestId('studio-production-direct-balance-warning')).toBeNull();
    });
  });

  it('offers no local choice when main reports no availability', async () => {
    await render(api(state()));
    await click('studio-production-direct-btn');
    expect(byTestId('studio-production-direct-step-clips-local-btn')).toBeNull();
  });

  it('offers no product photo for a short film', async () => {
    await render(api(state({ template: 'short_film', durationMs: 60_000 })));
    await click('studio-production-direct-btn');
    expect(byTestId('studio-production-direct-product')).toBeNull();
  });

  it('reopens the session already directing the production, with no dialog', async () => {
    const directApi = api(state({ session: { sessionId: 'live', title: 'Direct: shoe' } }));
    const onDirected = await render(directApi);
    await click('studio-production-direct-btn');
    expect(onDirected).toHaveBeenCalledWith('live');
    expect(byTestId('studio-production-direct-dialog')).toBeNull();
    expect(directApi.start).not.toHaveBeenCalled();
  });

  it('asks for a new brief on a fresh open, even with a session already directing', async () => {
    const directApi = api(state({ session: { sessionId: 'live', title: 'Direct: shoe' } }));
    const onDirected = await render(directApi);
    await click('fresh-direct-btn');
    expect(byTestId('studio-production-direct-dialog')).not.toBeNull();
    expect(byTestId('studio-production-direct-submit-btn')?.textContent).toBe('Start a new direction');
    expect(onDirected).not.toHaveBeenCalled();
  });

  it('shows why reopening the directed session failed', async () => {
    const directApi = api(state({ session: { sessionId: 'live', title: 'Direct: shoe' } }));
    await render(
      directApi,
      vi.fn(async () => {
        throw new Error('Gone');
      })
    );
    await click('studio-production-direct-btn');
    expect(byTestId('studio-production-direct-error')?.textContent).toBe('Gone');
    expect(byTestId('studio-production-direct-dialog')).toBeNull();
  });

  it('titles the field Product context with a single add control', async () => {
    await render(api(state()));
    await click('studio-production-direct-btn');
    expect(byTestId('studio-production-direct-product')?.textContent).toContain('Product context (optional)');
    expect(byTestId('studio-production-direct-context-add-btn')).not.toBeNull();
    expect(byTestId('studio-production-direct-product-btn')).toBeNull();
    expect(byTestId('direct-dialog-product-photo-upload-btn')).toBeNull();
  });

  it('lists several files and a folder, and sends images and other files apart', async () => {
    const directApi = api(state({ brief: 'A shoe ad' }));
    const doc = 'd'.repeat(24);
    const addContext = vi.fn(async () =>
      ok<ProductionContextAdded | null>(
        added({
          files: [
            { fileId: PHOTO, name: 'shoe.png', image: true },
            { fileId: doc, name: 'spec.pdf', image: false },
          ],
          folder: '/work/shoe',
        })
      )
    );
    await render(directApi, vi.fn(), { ...library, addContext });
    await click('studio-production-direct-btn');
    await click('studio-production-direct-context-add-btn');
    expect(byTestId('studio-production-direct-context-list')?.textContent).toContain('/work/shoe');
    expect(byTestId('studio-production-direct-context-list')?.textContent).toContain('spec.pdf');
    await click('studio-production-direct-submit-btn');
    expect(directApi.start).toHaveBeenCalledWith({
      id: ID,
      brief: 'A shoe ad',
      steps: {},
      productFileIds: [PHOTO],
      contextFileIds: [doc],
    });
  });

  it('adds the project text after the typed brief and keeps the dropped images on Use in the brief', async () => {
    const directApi = api(state({ brief: '' }));
    const projectScan = vi.fn(async () =>
      ok({ name: 'Bike4Mind', tagline: 'AI studio', copy: [], colors: [], hasPage: false })
    );
    const importProject = vi.fn(async () =>
      ok({ screenFileIds: [], logoFileId: null, skipped: [], detail: {} as never })
    );
    await render(directApi, vi.fn(), {
      ...library,
      linkedFolder: vi.fn(async () => ok<string | null>('/work/b4m')),
      projectScan,
      importProject,
    } as Library);
    await click('studio-production-direct-btn');
    type('studio-production-direct-brief-input', 'A 20 second launch ad');
    await click('studio-production-direct-context-add-btn');
    await click('studio-production-project-apply-btn');
    expect((byTestId('studio-production-direct-brief-input') as HTMLTextAreaElement).value).toBe(
      'A 20 second launch ad\n\nBike4Mind: AI studio'
    );
    expect(byTestId('studio-production-direct-context-list')?.textContent).toContain('shoe.png');
    await click('studio-production-direct-submit-btn');
    expect(directApi.start).toHaveBeenCalledWith(
      expect.objectContaining({ brief: 'A 20 second launch ad\n\nBike4Mind: AI studio', productFileIds: [PHOTO] })
    );
  });

  describe('what local clips take from the linked folder', () => {
    const available = { available: true };
    const local: DirectLocalSteps = {
      images: available,
      clips: available,
      voiceover: available,
      music: available,
      soundEffects: available,
    };
    const localUse = async (overrides: Partial<ProductionDirectState>, scan: object) => {
      const importProject = vi.fn();
      await render(api(state({ local, localImageBackend: RENDERED_FRAMES_LABEL, ...overrides })), vi.fn(), {
        ...library,
        linkedFolder: vi.fn(async () => ok<string | null>('/work/b4m')),
        projectScan: vi.fn(async () => ok({ copy: [], colors: [], hasPage: false, ...scan })),
        importProject,
      } as Library);
      await click('studio-production-direct-btn');
      expect(importProject).not.toHaveBeenCalled();
      return byTestId('studio-production-project-local-use')?.textContent;
    };
    const found = { colors: ['#0B6BCB'], logoName: 'logo.png', screenNames: ['editor.png'] };

    it('names the colours, logo and screens without an import', async () => {
      const text = await localUse({ modes: { images: 'local' } }, found);
      expect(text).toContain('colors, logo (logo.png), product screens (editor.png)');
      expect(text).not.toContain('No app screenshots');
    });

    it('says plainly when nothing usable was found', async () => {
      const text = await localUse({ modes: { images: 'local' } }, {});
      expect(text).toContain('Nothing usable for local clips was found');
      expect(text).toContain('No app screenshots were found');
    });

    it('promises no screens for clips made from cloud images', async () => {
      const text = await localUse({ modes: { clips: 'local' } }, found);
      expect(text).toContain('colors, logo (logo.png)');
      expect(text).not.toContain('screens');
    });

    it('says local clips are written from the folder and what is sent to which model', async () => {
      const director = { model: 'Claude Opus 5', local: false, holdCredits: 100, sceneCredits: 50 };
      const pricing = { imageCredits: 10, videoModelIds: null, musicModelIds: null, director };
      const text = await localUse({ pricing, modes: { images: 'local', clips: 'local' } }, found);
      expect(text).toContain('writes each shot as its own scene');
      expect(text).toContain('plain template');
      const sent = byTestId('studio-production-direct-folder-sent')?.textContent;
      expect(sent).toContain('excerpts it reads');
      expect(sent).toContain('contact sheets');
      expect(sent).toContain('sent to Claude Opus 5 through Bike4Mind');
      expect(byTestId('studio-production-direct-director-cost')?.textContent).toContain('adds roughly 200 credits');
      expect(document.body.textContent).not.toMatch(/nothing is (sent|uploaded)/i);
    });

    it('says a summary is sent when no scenes are written', async () => {
      await localUse({}, found);
      expect(byTestId('studio-production-direct-folder-sent')?.textContent).toContain('short summary');
    });

    it('is absent when every step is on the cloud', async () => {
      expect(await localUse({}, found)).toBeUndefined();
    });
  });

  it('merges project text into a brief once', () => {
    expect(withProjectBrief('', 'Proj')).toBe('Proj');
    expect(withProjectBrief('Mine', 'Proj')).toBe('Mine\n\nProj');
    expect(withProjectBrief('Mine\n\nProj', 'Proj')).toBe('Mine\n\nProj');
  });

  it('removes a file before starting', async () => {
    const directApi = api(state({ brief: 'A shoe ad' }));
    await render(directApi);
    await click('studio-production-direct-btn');
    await click('studio-production-direct-context-add-btn');
    await click(`studio-production-direct-context-remove-${PHOTO}-btn`);
    expect(byTestId('studio-production-direct-context-list')).toBeNull();
    await click('studio-production-direct-submit-btn');
    expect(directApi.start).toHaveBeenCalledWith({ id: ID, brief: 'A shoe ad', steps: {} });
  });

  it('shows a linked folder that survived reopening and unlinks it', async () => {
    const linkedFolder = vi.fn(async () => ok<string | null>('/work/shoe'));
    const clearLinkedFolder = vi.fn(async () => ok(null));
    await render(api(state()), vi.fn(), { ...library, linkedFolder, clearLinkedFolder });
    await click('studio-production-direct-btn');
    expect(byTestId('studio-production-direct-context-list')?.textContent).toContain('/work/shoe');
    await click('studio-production-direct-context-folder-remove-btn');
    expect(clearLinkedFolder).toHaveBeenCalledWith({ id: ID });
    expect(byTestId('studio-production-direct-context-list')).toBeNull();
  });

  it('shows progress while adding, then the skipped reason', async () => {
    let finish: (value: ProductionsResult<ProductionContextAdded | null>) => void = () => {};
    const addContext = vi.fn(
      () => new Promise<ProductionsResult<ProductionContextAdded | null>>(resolve => (finish = resolve))
    );
    await render(api(state({ brief: 'x' })), vi.fn(), { ...library, addContext });
    await click('studio-production-direct-btn');
    await click('studio-production-direct-context-add-btn');
    expect(byTestId('studio-production-direct-context-progress')).not.toBeNull();
    const submit = () => byTestId('studio-production-direct-submit-btn') as HTMLButtonElement;
    expect(submit().disabled).toBe(true);
    await act(async () =>
      finish(ok(added({ files: [], skipped: [{ name: 'big.png', reason: 'Choose a file up to 25 MB.' }] })))
    );
    expect(byTestId('studio-production-direct-context-progress')).toBeNull();
    expect(byTestId('studio-production-direct-context-error')?.textContent).toContain('big.png');
    expect(submit().disabled).toBe(false);
  });

  it('hides the control when the bridge has no addContext', async () => {
    await render(api(state()), vi.fn(), { image: library.image });
    await click('studio-production-direct-btn');
    expect(byTestId('studio-production-direct-context-add-btn')).toBeNull();
  });

  it('shows why a start failed and keeps the dialog open', async () => {
    const directApi = {
      state: vi.fn(async () => ok(state({ brief: 'x' }))),
      start: vi.fn(async () => ({ ok: false as const, error: { kind: 'failed' as const, message: 'Nope' } })),
    };
    const onDirected = await render(directApi);
    await click('studio-production-direct-btn');
    await click('studio-production-direct-submit-btn');
    expect(byTestId('studio-production-direct-error')?.textContent).toBe('Nope');
    expect(onDirected).not.toHaveBeenCalled();
  });

  it('closes the dialog once the session exists, without waiting on its first send', async () => {
    let release: () => void = () => undefined;
    const onDirected = vi.fn(
      () =>
        new Promise<void>(resolve => {
          release = resolve;
        })
    );
    await render(api(state({ brief: 'x' })), onDirected);
    await click('studio-production-direct-btn');
    await click('studio-production-direct-submit-btn');
    expect(onDirected).toHaveBeenCalledWith('fresh', 'Direct this production: shoe');
    expect(byTestId('studio-production-direct-dialog')).toBeNull();
    await act(async () => release());
  });

  it('shows a failed first send beside the button', async () => {
    const onDirected = vi.fn(async () => Promise.reject(new Error('Send refused')));
    await render(api(state({ brief: 'x' })), onDirected);
    await click('studio-production-direct-btn');
    await click('studio-production-direct-submit-btn');
    expect(byTestId('studio-production-direct-dialog')).toBeNull();
    expect(byTestId('studio-production-direct-error')?.textContent).toBe('Send refused');
  });
});
