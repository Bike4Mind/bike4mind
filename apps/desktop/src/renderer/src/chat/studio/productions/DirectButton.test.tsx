// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { CssVarsProvider } from '@mui/joy/styles';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AccountSelection, BillingAccount } from '@shared/account';
import { LOCAL_TOOLS_MODES, RENDERED_FRAMES_LABEL, type DirectLocalSteps } from '@shared/directSteps';
import type {
  ProductionContextAdded,
  ProductionDirectApi,
  ProductionDirectState,
  ProductionsApi,
  ProductionsResult,
} from '@shared/productions';
import { DirectButton, useDirectLauncher, type OnDirected } from './DirectButton';
import { withProjectBrief } from './DirectFields';

vi.mock('./templateSamples', () => ({
  templateSample: (id: string) => ({ video: `${id}.mp4`, poster: `${id}.jpg` }),
}));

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
    save: vi.fn(async () => ok(null)),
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
      {launcher.element}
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
const radio = (value: 'local' | 'cloud') =>
  byTestId(`studio-production-direct-source-${value}-radio`) as HTMLInputElement;
const expand = () => click('studio-production-direct-steps-toggle-btn');
const summary = () => byTestId('studio-production-direct-steps-summary')?.textContent;
const estimateText = () => byTestId('studio-production-direct-estimate')?.textContent ?? '';

const localAvailability = (...unavailable: (keyof DirectLocalSteps)[]): DirectLocalSteps => {
  const entry = (key: keyof DirectLocalSteps) =>
    unavailable.includes(key) ? { available: false, reason: `No local ${key}` } : { available: true };
  return {
    images: entry('images'),
    clips: entry('clips'),
    voiceover: entry('voiceover'),
    music: entry('music'),
    soundEffects: entry('soundEffects'),
  };
};

describe('the look on the Direct dialog', () => {
  const look = (id: string) => byTestId(`studio-production-direct-look-${id}`);
  const pressed = (id: string) => look(id)?.getAttribute('aria-pressed');

  it('defaults to No template and starts with the one picked', async () => {
    const directApi = api(state({ brief: 'A shoe ad' }));
    await render(directApi);
    await click('studio-production-direct-btn');
    expect(pressed('none')).toBe('true');
    await click('studio-production-direct-look-cinematic');
    expect(pressed('cinematic')).toBe('true');
    await click('studio-production-direct-submit-btn');
    expect(directApi.start).toHaveBeenCalledWith({ id: ID, brief: 'A shoe ad', steps: {}, look: 'cinematic' });
  });

  it('shows the saved look and clears it as part of starting without one', async () => {
    const directApi = api(state({ brief: 'A shoe ad', look: 'cinematic' }));
    await render(directApi);
    await click('studio-production-direct-btn');
    expect(pressed('cinematic')).toBe('true');
    await click('studio-production-direct-look-none');
    await click('studio-production-direct-submit-btn');
    expect(directApi.save).not.toHaveBeenCalled();
    expect(directApi.start).toHaveBeenCalledWith({ id: ID, brief: 'A shoe ad', steps: {}, look: null });
  });

  it('keeps the draft available when starting with no template fails', async () => {
    const directApi = api(state({ brief: 'A shoe ad', look: 'cinematic' }));
    directApi.start.mockRejectedValueOnce(new Error('Save refused'));
    await render(directApi);
    await click('studio-production-direct-btn');
    await click('studio-production-direct-look-none');
    await click('studio-production-direct-submit-btn');
    expect(pressed('none')).toBe('true');
    expect(byTestId('studio-production-direct-error')?.textContent).toBe('Save refused');
  });

  it('keeps the picked look when the dialog is cancelled', async () => {
    const directApi = api(state());
    await render(directApi);
    await click('studio-production-direct-btn');
    await click('studio-production-direct-look-bold-type');
    await click('studio-production-direct-cancel-btn');
    expect(directApi.save).toHaveBeenCalledWith({ id: ID, look: 'bold-type' });
  });

  it('plays a sample without choosing that look', async () => {
    await render(api(state()));
    await click('studio-production-direct-btn');
    await click('studio-production-direct-look-cinematic-play-btn');
    expect(byTestId('template-sample-video')?.getAttribute('src')).toBe('cinematic.mp4');
    expect(pressed('none')).toBe('true');
    await click('studio-production-direct-look-sample-close-btn');
    expect(byTestId('template-sample-video')).toBeNull();
    expect(byTestId('studio-production-direct-dialog')).not.toBeNull();
  });
});

describe('DirectButton', () => {
  it('starts a directed session from the brief, steps and product photo', async () => {
    const directApi = api(state({ brief: 'Saved brief' }));
    const onDirected = await render(directApi);
    await click('studio-production-direct-btn');
    expect((byTestId('studio-production-direct-brief-input') as HTMLTextAreaElement).value).toBe('Saved brief');
    type('studio-production-direct-brief-input', 'A shoe ad');
    await expand();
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
    await expand();
    for (const key of ['storyboard', 'images', 'timeline']) {
      expect(checkbox(key).checked).toBe(true);
      expect(checkbox(key).disabled).toBe(true);
    }
    for (const key of ['clips', 'music', 'soundEffects', 'captions']) expect(checkbox(key).checked).toBe(true);
    expect(checkbox('voiceover').checked).toBe(false);
  });

  it('updates the estimate and the summary as steps are toggled', async () => {
    await render(api(state()));
    await click('studio-production-direct-btn');
    await expand();
    const before = estimateText();
    expect(before).toMatch(/^Estimated cost: about [\d,]+ credits/);
    expect(summary()).toBe('All steps');
    await click('studio-production-direct-step-voiceover-checkbox');
    expect(estimateText()).not.toBe(before);
    expect(summary()).toBe('7 of 8 steps');
  });

  it('keeps the steps collapsed until the header is pressed', async () => {
    await render(api(state()));
    await click('studio-production-direct-btn');
    const toggle = () => byTestId('studio-production-direct-steps-toggle-btn');
    expect(toggle()?.getAttribute('aria-expanded')).toBe('false');
    expect(checkbox('music')).toBeNull();
    await expand();
    expect(toggle()?.getAttribute('aria-expanded')).toBe('true');
    expect(checkbox('music')).not.toBeNull();
    await expand();
    expect(checkbox('music')).toBeNull();
  });

  it('marks a step with no usable model as unavailable, even while collapsed', async () => {
    await render(api(state({ pricing: { imageCredits: 10, videoModelIds: [], musicModelIds: null } })));
    await click('studio-production-direct-btn');
    expect(summary()).toBe('7 of 8 steps, 1 unavailable');
    await expand();
    expect(checkbox('clips').checked).toBe(false);
    expect(checkbox('clips').disabled).toBe(true);
    expect(byTestId('studio-production-direct-step-clips-reason')?.textContent).toBe('Not available on your account');
  });

  it('lays the fields out from brief to estimate', async () => {
    await render(api(state({ local: localAvailability() })));
    await click('studio-production-direct-btn');
    const order = ['brief-input', 'product', 'source', 'steps', 'estimate', 'submit-btn'].map(
      id => byTestId(`studio-production-direct-${id}`) as HTMLElement
    );
    order.slice(1).forEach((element, index) => {
      expect(order[index]?.compareDocumentPosition(element)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    });
  });

  it('counts scenes written for a template with a product image and no folder, in every ratio', async () => {
    const director = { model: 'Claude Opus 5', local: false, holdCredits: 808, priceScale: 1 };
    const pricing = { imageCredits: 10, videoModelIds: null, musicModelIds: null, director, ratios: 3 };
    const local = localAvailability();
    const modes = { images: 'local', clips: 'local' } as const;
    await render(api(state({ pricing, local, modes, look: 'cinematic', productFileIds: [PHOTO] })));
    await click('studio-production-direct-btn');
    expect(estimateText()).toBe('Estimated cost: about 6,000 credits');
  });

  it('carries no explanatory copy', async () => {
    const director = { model: 'Claude Opus 5', local: false, holdCredits: 808, priceScale: 1 };
    const pricing = { imageCredits: 10, videoModelIds: null, musicModelIds: null, director };
    await render(api(state({ pricing, local: localAvailability(), localImageBackend: RENDERED_FRAMES_LABEL })));
    await click('studio-production-direct-btn');
    await expand();
    await click('studio-production-direct-source-local-radio');
    expect(document.body.textContent).not.toMatch(
      /always runs|Locally:|not free|storyboard and orchestration|Based on about|Images become|asks before|Runs locally|key frame/
    );
  });

  it('selects Bike4Mind by default and switches every local step at once', async () => {
    const directApi = api(state({ brief: 'A shoe ad', local: localAvailability() }));
    await render(directApi);
    await click('studio-production-direct-btn');
    expect(radio('cloud').checked).toBe(true);
    expect(radio('local').checked).toBe(false);
    expect(byTestId('studio-production-direct-voice-select')).toBeNull();
    const cloud = estimateText();
    await click('studio-production-direct-source-local-radio');
    expect(estimateText()).not.toBe(cloud);
    expect(byTestId('studio-production-direct-voice-select')).not.toBeNull();
    await click('studio-production-direct-submit-btn');
    expect(directApi.start).toHaveBeenCalledWith({
      id: ID,
      brief: 'A shoe ad',
      steps: {},
      modes: { images: 'local', clips: 'local', voiceover: 'local', music: 'local', soundEffects: 'local' },
      voice: 'af_heart',
    });
  });

  it('turns an unavailable local step off rather than paying for it, and gives the choice back', async () => {
    const directApi = api(
      state({
        brief: 'A shoe ad',
        local: localAvailability('clips'),
        pricing: { ...state().pricing, director: { model: 'Local', local: true, holdCredits: 0, priceScale: 0 } },
      })
    );
    await render(directApi);
    await click('studio-production-direct-btn');
    await click('studio-production-direct-source-local-radio');
    expect(summary()).toBe('7 of 8 steps, 1 unavailable');
    expect(estimateText()).toBe('Estimated cost: about 0 credits');
    await expand();
    expect(checkbox('clips').checked).toBe(false);
    expect(checkbox('clips').disabled).toBe(true);
    expect(byTestId('studio-production-direct-step-clips-reason')?.textContent).toBe('No local clips');

    await click('studio-production-direct-source-cloud-radio');
    expect(checkbox('clips').checked).toBe(true);
    expect(checkbox('clips').disabled).toBe(false);

    await click('studio-production-direct-source-local-radio');
    await click('studio-production-direct-submit-btn');
    expect(directApi.start).toHaveBeenCalledWith(
      expect.objectContaining({
        steps: { clips: false },
        modes: LOCAL_TOOLS_MODES,
      })
    );
  });

  it('selects Local tools when any saved step is local, with the saved voice', async () => {
    const local = localAvailability();
    const directApi = api(state({ brief: 'A shoe ad', local, modes: { voiceover: 'local' }, voice: 'bf_emma' }));
    await render(directApi);
    await click('studio-production-direct-btn');
    expect(radio('local').checked).toBe(true);
    await click('studio-production-direct-submit-btn');
    expect(directApi.start).toHaveBeenCalledWith(expect.objectContaining({ voice: 'bf_emma' }));
  });

  it('disables Local tools with the reason when images cannot run here', async () => {
    await render(api(state({ local: localAvailability('images') })));
    await click('studio-production-direct-btn');
    expect(radio('local').disabled).toBe(true);
    expect(radio('cloud').checked).toBe(true);
    expect(byTestId('studio-production-direct-source-local-reason')?.textContent).toBe('No local images');
  });

  it('waits for a choice rather than turning a saved local run into a paid one', async () => {
    const local = localAvailability('images');
    const directApi = api(state({ brief: 'A shoe ad', local, modes: { clips: 'local' } }));
    await render(directApi);
    await click('studio-production-direct-btn');
    const submit = () => byTestId('studio-production-direct-submit-btn') as HTMLButtonElement;
    expect(radio('cloud').checked).toBe(false);
    expect(submit().disabled).toBe(true);
    await click('studio-production-direct-source-cloud-radio');
    expect(submit().disabled).toBe(false);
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
    const director = { model: 'Claude Opus 5', local: false, holdCredits: 808, priceScale: 1 };
    const pricing = { imageCredits: 10, videoModelIds: null, musicModelIds: null, director };

    it('counts a cloud director when every step runs locally', async () => {
      await render(api(state({ pricing, local, modes: ALL_LOCAL })));
      await click('studio-production-direct-btn');
      expect(byTestId('studio-production-direct-estimate')?.textContent).toBe('Estimated cost: about 2,500 credits');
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
      const localDirector = { ...pricing, director: { model: 'qwen3', local: true, holdCredits: 0, priceScale: 0 } };
      await render(
        api(state({ pricing: localDirector, local, modes: ALL_LOCAL })),
        vi.fn(),
        library,
        selectionWith(personal(0))
      );
      await click('studio-production-direct-btn');
      expect(byTestId('studio-production-direct-estimate')?.textContent).toBe('Estimated cost: about 0 credits');
      expect(byTestId('studio-production-direct-balance-warning')).toBeNull();
    });
  });

  it('offers no local choice when main reports no availability', async () => {
    await render(api(state()));
    await click('studio-production-direct-btn');
    expect(radio('local')).toBeNull();
    expect(radio('cloud').checked).toBe(true);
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

  it('adds the project text after the typed brief and keeps the dropped images on Add to brief', async () => {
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
    await click('studio-production-project-toggle-btn');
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
      await click('studio-production-project-toggle-btn');
      expect(importProject).not.toHaveBeenCalled();
      return byTestId('studio-production-project-local-use')?.textContent;
    };
    const found = { colors: ['#0B6BCB'], logoName: 'logo.png', screenNames: ['editor.png'] };

    it('names the colours, logo and screens without an import', async () => {
      const text = await localUse({ modes: { images: 'local' }, steps: { clips: false } }, found);
      expect(text).toContain('colors, logo (logo.png), product screens (editor.png)');
      expect(text).not.toContain('No app screenshots');
    });

    it('says plainly when nothing usable was found', async () => {
      const text = await localUse({ modes: { images: 'local' }, steps: { clips: false } }, {});
      expect(text).toContain('Nothing usable for local clips was found');
      expect(text).toContain('No app screenshots were found');
    });

    it('says local clips are written from the folder', async () => {
      const director = { model: 'Claude Opus 5', local: false, holdCredits: 100, priceScale: 1 };
      const pricing = { imageCredits: 10, videoModelIds: null, musicModelIds: null, director };
      const text = await localUse({ pricing, modes: { images: 'local', clips: 'local' } }, found);
      expect(text).toContain('writes each shot as its own scene');
      expect(text).toContain('plain layout');
      expect(estimateText()).toBe('Estimated cost: about 10,600 credits');
      expect(document.body.textContent).not.toMatch(/nothing is (sent|uploaded)/i);
    });

    it('is absent when every step is on the cloud', async () => {
      expect(await localUse({}, found)).toBeUndefined();
    });
  });

  describe('the Project details row', () => {
    const scanned = {
      name: 'Bike4Mind',
      copy: [],
      colors: ['#0B6BCB'],
      logoName: 'logo.png',
      hasPage: true,
    };
    type Importer = NonNullable<Library['importProject']>;
    const imported: Importer = async () =>
      ok({ screenFileIds: [], logoFileId: null, skipped: [], detail: {} as never });
    const open = async (importProject: Importer = imported, projectScan = vi.fn(async () => ok(scanned))) => {
      await render(api(state()), vi.fn(), {
        ...library,
        linkedFolder: vi.fn(async () => ok<string | null>('/work/b4m')),
        projectScan,
        importProject,
      } as Library);
      await click('studio-production-direct-btn');
      return projectScan;
    };
    const toggle = () => byTestId('studio-production-project-toggle-btn');
    const briefInput = () => byTestId('studio-production-project-brief-input') as HTMLTextAreaElement | null;

    it('is closed by default, summarises what was found and shows no send note', async () => {
      await open();
      expect(toggle()?.getAttribute('aria-expanded')).toBe('false');
      expect(byTestId('studio-production-project-summary')?.textContent).toBe('Bike4Mind, 1 color, logo, screenshots');
      expect(briefInput()).toBeNull();
      expect(byTestId('studio-production-project-apply-btn')).toBeNull();
      expect(document.body.textContent).not.toContain('Directing sends');
    });

    it('keeps edits and ticks across close and reopen without rescanning', async () => {
      const projectScan = await open();
      await click('studio-production-project-toggle-btn');
      type('studio-production-project-brief-input', 'My own words');
      await click('studio-production-project-logo-checkbox');
      await click('studio-production-project-toggle-btn');
      expect(briefInput()).toBeNull();
      await click('studio-production-project-toggle-btn');
      expect(briefInput()?.value).toBe('My own words');
      expect((byTestId('studio-production-project-logo-checkbox') as HTMLInputElement).checked).toBe(false);
      expect(projectScan).toHaveBeenCalledTimes(1);
    });

    it('claims no upload when nothing is ticked', async () => {
      await open();
      await click('studio-production-project-toggle-btn');
      const note = () => byTestId('studio-production-project-upload-note')?.textContent;
      expect(note()).toContain('uploads the ticked logo and screenshots');
      await click('studio-production-project-logo-checkbox');
      await click('studio-production-project-screens-checkbox');
      expect(note()).toContain('no files are uploaded');
    });

    it('keeps import errors and results visible when closed', async () => {
      const importProject = vi
        .fn<Importer>()
        .mockResolvedValueOnce({ ok: false, error: { kind: 'failed', message: 'Upload refused' } })
        .mockResolvedValueOnce(ok({ screenFileIds: [], logoFileId: PHOTO, skipped: [], detail: {} as never }));
      await open(importProject);
      const reapply = async () => {
        await click('studio-production-project-toggle-btn');
        await click('studio-production-project-apply-btn');
        await click('studio-production-project-toggle-btn');
        expect(toggle()?.getAttribute('aria-expanded')).toBe('false');
      };
      await reapply();
      expect(byTestId('studio-production-project-error')?.textContent).toBe('Upload refused');
      await reapply();
      expect(byTestId('studio-production-project-outcome')?.textContent).toBe('Logo added to the brand kit.');
    });

    it('says an import is still running when closed', async () => {
      await open(vi.fn<Importer>(() => new Promise(() => {})));
      await click('studio-production-project-toggle-btn');
      await click('studio-production-project-apply-btn');
      await click('studio-production-project-toggle-btn');
      expect(byTestId('studio-production-project-summary')?.textContent).toBe('Adding...');
    });

    it('shows a scan error with no row to open', async () => {
      await open(
        imported,
        vi.fn(async () => {
          throw new Error('Unreadable folder');
        })
      );
      expect(byTestId('studio-production-project-error')?.textContent).toBe('Unreadable folder');
      expect(toggle()).toBeNull();
    });
  });

  it('merges project text into a brief once', () => {
    expect(withProjectBrief('', 'Proj')).toBe('Proj');
    expect(withProjectBrief('Mine', 'Proj')).toBe('Mine\n\nProj');
    expect(withProjectBrief('Mine\n\nProj', 'Proj')).toBe('Mine\n\nProj');
  });

  it('shows saved product images and context files, and removes them where they are saved', async () => {
    const doc = 'd'.repeat(24);
    const files = [{ fileId: doc, name: 'spec.pdf', image: false }];
    const directApi = api(state({ brief: 'A shoe ad', productFileIds: [PHOTO], files }));
    await render(directApi);
    await click('studio-production-direct-btn');
    const list = () => byTestId('studio-production-direct-context-list')?.textContent;
    expect(list()).toContain('Product image');
    expect(list()).toContain('spec.pdf');
    await click(`studio-production-direct-context-remove-${PHOTO}-btn`);
    expect(directApi.save).toHaveBeenCalledWith({ id: ID, removeProductId: PHOTO });
    await click(`studio-production-direct-context-remove-${doc}-btn`);
    expect(directApi.save).toHaveBeenLastCalledWith({ id: ID, files: [] });
    expect(list()).toBeUndefined();
  });

  it('keeps what was edited when the dialog is cancelled, and saves nothing untouched', async () => {
    const directApi = api(state({ brief: 'A shoe ad' }));
    await render(directApi);
    await click('studio-production-direct-btn');
    await click('studio-production-direct-cancel-btn');
    expect(directApi.save).not.toHaveBeenCalled();
    await click('studio-production-direct-btn');
    type('studio-production-direct-brief-input', 'A better ad');
    await expand();
    await click('studio-production-direct-step-music-checkbox');
    await click('studio-production-direct-cancel-btn');
    expect(directApi.save).toHaveBeenCalledWith({ id: ID, brief: 'A better ad', steps: { music: false } });
  });

  it('waits for a cancelled edit to be saved before reading the production again', async () => {
    const directApi = api(state({ brief: 'A shoe ad' }));
    let finish: () => void = () => undefined;
    directApi.save.mockImplementationOnce(() => new Promise(resolve => (finish = () => resolve(ok(null)))));
    await render(directApi);
    await click('studio-production-direct-btn');
    type('studio-production-direct-brief-input', 'A better ad');
    await click('studio-production-direct-cancel-btn');
    await click('studio-production-direct-btn');
    expect(directApi.state).toHaveBeenCalledTimes(1);
    expect(byTestId('studio-production-direct-dialog')).not.toBeNull();
    await act(async () => finish());
    expect(byTestId('studio-production-direct-dialog')).toBeNull();
    await click('studio-production-direct-btn');
    expect(directApi.state).toHaveBeenCalledTimes(2);
  });

  it('keeps a cancelled draft open for retry when saving fails', async () => {
    const directApi = api(state({ brief: 'A shoe ad' }));
    directApi.save.mockRejectedValueOnce(new Error('Save refused'));
    await render(directApi);
    await click('studio-production-direct-btn');
    type('studio-production-direct-brief-input', 'A better ad');
    await click('studio-production-direct-cancel-btn');
    expect(byTestId('studio-production-direct-error')?.textContent).toBe('Save refused');
    expect((byTestId('studio-production-direct-brief-input') as HTMLTextAreaElement).value).toBe('A better ad');
    await click('studio-production-direct-cancel-btn');
    expect(directApi.save).toHaveBeenLastCalledWith({ id: ID, brief: 'A better ad' });
    expect(byTestId('studio-production-direct-dialog')).toBeNull();
  });

  it('requires an explicit cloud choice when a saved local run cannot read capabilities', async () => {
    const directApi = api(state({ brief: 'A shoe ad', modes: LOCAL_TOOLS_MODES }));
    await render(directApi);
    await click('studio-production-direct-btn');
    expect((byTestId('studio-production-direct-submit-btn') as HTMLButtonElement).disabled).toBe(true);
    await click('studio-production-direct-source-cloud-radio');
    await click('studio-production-direct-submit-btn');
    expect(directApi.start).toHaveBeenCalledWith({ id: ID, brief: 'A shoe ad', steps: {}, modes: {} });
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
      save: vi.fn(async () => ok(null)),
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
