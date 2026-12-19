import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { getThemeConfig } from '@client/app/utils/themes';
import { DEFAULT_REALTIME_VOICES_SETTING, type RealtimeVoicesSetting } from '@bike4mind/common';

const h = vi.hoisted(() => ({
  mutateAsync: vi.fn(),
  apiGet: vi.fn(),
  stored: { current: undefined as unknown },
  realtimeEnabled: { current: true },
}));

vi.mock('@tanstack/react-router', () => ({
  useBlocker: () => ({ status: 'idle' }),
  useRouter: () => ({
    state: { location: { pathname: '/admin', search: { tab: 'voice-settings' } } },
    navigate: vi.fn(),
  }),
}));
vi.mock('@client/app/hooks/data/settings', () => ({
  useUpdateSettings: () => ({ mutateAsync: h.mutateAsync, isPending: false }),
}));
vi.mock('@client/app/contexts/AdminSettingsContext', () => ({
  useAdminSettings: () => ({
    getSettingObject: (_key: string, fallback: unknown) => h.stored.current ?? fallback,
    getSettingBoolean: () => h.realtimeEnabled.current,
  }),
}));
vi.mock('@client/app/contexts/ApiContext', () => ({ api: { get: h.apiGet } }));

import { RealtimeVoicesSection } from './RealtimeVoicesSetting';

class FakeAudio {
  static instances: FakeAudio[] = [];
  listeners: Record<string, Array<() => void>> = {};
  pause = vi.fn();
  play = vi.fn(() => Promise.resolve());

  constructor(public src: string) {
    FakeAudio.instances.push(this);
  }

  addEventListener(type: string, fn: () => void) {
    (this.listeners[type] ??= []).push(fn);
  }
}

const appTheme = extendTheme({ ...getThemeConfig() });
const [SARAH, WILL, JESSICA] = DEFAULT_REALTIME_VOICES_SETTING.voices;
const T = 'admin-realtime-voices';

const agentAnswers = (body: object) => h.apiGet.mockResolvedValue({ data: body });

const renderSection = (stored?: unknown) => {
  h.stored.current = stored;
  return render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <CssVarsProvider theme={appTheme}>
        <RealtimeVoicesSection />
      </CssVarsProvider>
    </QueryClientProvider>
  );
};

const input = (testId: string) => screen.getByTestId(testId) as HTMLInputElement;
const type = (testId: string, value: string) => fireEvent.change(input(testId), { target: { value } });
const helperOf = (testId: string) => input(testId).closest('.MuiFormControl-root')?.textContent ?? '';
// Every voice row has a remove button; the default row has none.
const rowIds = () => [
  ...(screen.queryByTestId(`${T}-row-default`) ? ['default'] : []),
  ...screen
    .queryAllByTestId(new RegExp(`^${T}-row-.+-remove-btn$`))
    .map(button => button.getAttribute('data-testid')!.slice(`${T}-row-`.length, -'-remove-btn'.length)),
];
const save = async () => {
  fireEvent.click(screen.getByTestId('admin-save-confirm-btn'));
  await waitFor(() => expect(h.mutateAsync).toHaveBeenCalledTimes(1));
  return h.mutateAsync.mock.calls[0][0] as { key: string; value: RealtimeVoicesSetting };
};

beforeEach(() => {
  vi.clearAllMocks();
  h.realtimeEnabled.current = true;
  h.mutateAsync.mockResolvedValue({});
  agentAnswers({
    voiceOverride: true,
    supported: [
      { label: 'Roger', voiceId: 'roger-id' },
      { label: 'Sarah', voiceId: SARAH.id },
      { label: 'Will', voiceId: WILL.id },
      { label: 'Nova', voiceId: 'nova-id' },
    ],
  });
  FakeAudio.instances = [];
  vi.stubGlobal('Audio', FakeAudio);
});

afterEach(() => vi.unstubAllGlobals());

describe('RealtimeVoicesSection', () => {
  it('lists the default voice, then the stored voices in order, with no SaveBar until an edit', async () => {
    renderSection();

    expect(screen.getByTestId(`${T}-section`)).toBeTruthy();
    expect(rowIds()).toEqual(['default', SARAH.id, WILL.id, JESSICA.id]);
    expect(input(`${T}-row-default-label`).value).toBe('Roger');
    expect(input(`${T}-row-${SARAH.id}-name`).value).toBe('Sarah');
    expect(screen.queryByTestId('admin-save-bar')).toBeNull();
    await waitFor(() => expect(h.apiGet).toHaveBeenCalledWith('/api/admin/voice-realtime/agent-voices'));
  });

  it('shows each voice as offered, disabled or not on the agent', async () => {
    renderSection({ ...DEFAULT_REALTIME_VOICES_SETTING, voices: [SARAH, { ...WILL, enabled: false }, JESSICA] });

    await waitFor(() => expect(screen.getByTestId(`${T}-row-${SARAH.id}-status`).textContent).toBe('Offered'));
    expect(screen.getByTestId(`${T}-row-${WILL.id}-status`).textContent).toBe('Disabled');
    expect(screen.getByTestId(`${T}-row-${JESSICA.id}-status`).textContent).toBe('Not on agent');
    expect(screen.getByTestId(`${T}-row-default-status`).textContent).toBe('Offered');
  });

  it('lists the agent voices with no row, and adds one with its label and voice id', async () => {
    renderSection();

    const add = await screen.findByTestId(`${T}-agent-missing-Nova-add-btn`);
    expect(screen.queryByTestId(`${T}-agent-missing-Sarah-add-btn`)).toBeNull();
    expect(screen.queryByTestId(`${T}-agent-missing-Roger-add-btn`)).toBeNull();
    fireEvent.click(add);

    expect(rowIds()).toEqual(['default', SARAH.id, WILL.id, JESSICA.id, 'nova-id']);
    expect(input(`${T}-row-nova-id-label`).value).toBe('Nova');
    expect(input(`${T}-row-nova-id-name`).value).toBe('Nova');
    expect(screen.queryByTestId(`${T}-agent-missing-Nova-add-btn`)).toBeNull();
    expect(screen.getByTestId(`${T}-row-nova-id-status`).textContent).toBe('Offered');

    const { key, value } = await save();
    expect(key).toBe('voiceRealtimeVoices');
    expect(value.voices.at(-1)).toEqual({
      id: 'nova-id',
      name: 'Nova',
      label: 'Nova',
      description: '',
      hue: 200,
      enabled: true,
    });
  });

  it('adds a blank voice that blocks the save until its fields are filled', async () => {
    renderSection();
    fireEvent.click(screen.getByTestId(`${T}-add-btn`));

    expect(helperOf(`${T}-row-new-3-name`)).toContain('Required');
    expect(helperOf(`${T}-row-new-3-id`)).toContain('Required');
    expect(screen.getByTestId('admin-save-confirm-btn')).toBeDisabled();
    expect(screen.getByTestId('admin-save-bar').textContent).toContain('Fix the highlighted fields');

    type(`${T}-row-new-3-id`, 'river-id');
    type(`${T}-row-river-id-name`, 'River');
    type(`${T}-row-river-id-label`, 'River');
    expect(screen.getByTestId('admin-save-confirm-btn')).toBeEnabled();
  });

  it('flags a label another voice uses, the default voice included, in any letter case', () => {
    renderSection();

    type(`${T}-row-${WILL.id}-label`, 'sarah');
    expect(helperOf(`${T}-row-${WILL.id}-label`)).toContain('Another voice has this label');

    type(`${T}-row-${WILL.id}-label`, 'ROGER');
    expect(helperOf(`${T}-row-${WILL.id}-label`)).toContain('Another voice has this label');
    expect(screen.getByTestId('admin-save-confirm-btn')).toBeDisabled();
  });

  it('refuses a sample URL the app cannot play, naming the hosts it can', () => {
    renderSection();

    type(`${T}-row-${SARAH.id}-sample-url`, 'http://storage.googleapis.com/a.mp3');
    expect(helperOf(`${T}-row-${SARAH.id}-sample-url`)).toContain('An https URL on googleapis.com');
    expect(screen.getByTestId(`${T}-row-${SARAH.id}-sample-btn`)).toBeDisabled();
    expect(screen.getByTestId('admin-save-confirm-btn')).toBeDisabled();
  });

  it('saves a disabled voice, a new order and a removal through the settings update', async () => {
    renderSection();

    fireEvent.click(screen.getByTestId(`${T}-row-${WILL.id}-enabled-switch`));
    fireEvent.click(screen.getByTestId(`${T}-row-${JESSICA.id}-up-btn`));
    fireEvent.click(screen.getByTestId(`${T}-row-${SARAH.id}-remove-btn`));
    expect(rowIds()).toEqual(['default', JESSICA.id, WILL.id]);
    expect(screen.getByTestId(`${T}-row-${JESSICA.id}-up-btn`)).toBeDisabled();
    expect(screen.getByTestId(`${T}-row-${WILL.id}-down-btn`)).toBeDisabled();

    const { value } = await save();
    expect(value.voices.map(voice => [voice.id, voice.enabled])).toEqual([
      [JESSICA.id, true],
      [WILL.id, false],
    ]);
  });

  it('drops a cleared sample URL from the saved voice', async () => {
    renderSection();

    type(`${T}-row-${SARAH.id}-sample-url`, '');
    expect(screen.queryByTestId(`${T}-row-${SARAH.id}-sample-btn`)).toBeNull();

    const { value } = await save();
    expect(value.voices[0]).not.toHaveProperty('sampleUrl');
  });

  it('plays a sample from a row, and stops it on a second press', () => {
    renderSection();
    const button = screen.getByTestId(`${T}-row-${SARAH.id}-sample-btn`);

    fireEvent.click(button);
    expect(FakeAudio.instances).toHaveLength(1);
    expect(FakeAudio.instances[0].src).toBe(SARAH.sampleUrl);
    expect(button).toHaveAttribute('aria-label', 'Stop Sarah sample');

    fireEvent.click(button);
    expect(FakeAudio.instances[0].pause).toHaveBeenCalled();
    expect(button).toHaveAttribute('aria-label', 'Play Sarah sample');
  });

  it('gives the default voice a sample button once it has a sample URL', () => {
    renderSection();
    expect(screen.queryByTestId(`${T}-row-default-sample-btn`)).toBeNull();

    const sampleUrl = 'https://storage.googleapis.com/samples/roger.mp3';
    type(`${T}-row-default-sample-url`, sampleUrl);
    fireEvent.click(screen.getByTestId(`${T}-row-default-sample-btn`));

    expect(FakeAudio.instances.at(-1)?.src).toBe(sampleUrl);
  });

  it.each([
    [
      'the agent is not configured',
      { voiceOverride: false, supported: [], error: 'not_configured' },
      'Realtime Voice Agent ID',
    ],
    [
      'the agent cannot be read',
      { voiceOverride: false, supported: [], error: 'agent_unavailable' },
      'could not be read',
    ],
    ['the agent takes no chosen voice', { voiceOverride: false, supported: [{ label: 'Sarah' }] }, 'voice override'],
  ])('explains why only the default is offered when %s, with no status on enabled voices', async (_, body, text) => {
    agentAnswers(body);
    renderSection({ ...DEFAULT_REALTIME_VOICES_SETTING, voices: [SARAH, { ...WILL, enabled: false }] });

    await waitFor(() => expect(screen.getByTestId(`${T}-agent-notice`).textContent).toContain(text));
    expect(screen.queryByTestId(`${T}-row-${SARAH.id}-status`)).toBeNull();
    expect(screen.getByTestId(`${T}-row-${WILL.id}-status`).textContent).toBe('Disabled');
  });

  it('says so when live voice calls are off, and still edits', () => {
    h.realtimeEnabled.current = false;
    renderSection();

    expect(screen.getByTestId(`${T}-disabled-notice`)).toBeTruthy();
    type(`${T}-row-${SARAH.id}-description`, 'Warm');
    expect(screen.getByTestId('admin-save-bar')).toBeTruthy();
  });

  it('falls back to the default list for a malformed stored value', () => {
    renderSection({ voices: 'nope' });
    expect(rowIds()).toEqual(['default', SARAH.id, WILL.id, JESSICA.id]);
  });

  it('locks the editor while the save is out', async () => {
    h.mutateAsync.mockReturnValue(new Promise(() => {}));
    renderSection();

    type(`${T}-row-${SARAH.id}-description`, 'Warm');
    await act(async () => {
      fireEvent.click(screen.getByTestId('admin-save-confirm-btn'));
    });

    expect(screen.getByTestId(`${T}-add-btn`)).toBeDisabled();
    expect(screen.getByTestId(`${T}-row-${SARAH.id}-remove-btn`)).toBeDisabled();
    expect(input(`${T}-row-${SARAH.id}-name`)).toBeDisabled();
    expect(within(screen.getByTestId(`${T}-row-${SARAH.id}`)).getByRole('switch')).toBeDisabled();
  });
});
