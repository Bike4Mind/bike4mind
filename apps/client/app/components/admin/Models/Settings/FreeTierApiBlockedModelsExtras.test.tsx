import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { settingsMap } from '@bike4mind/common';
import { getThemeConfig } from '@client/app/utils/themes';

const state = vi.hoisted(() => ({
  index: {} as { data?: { byId: Map<string, object>; truncated: boolean }; isLoading: boolean },
  mutateAsync: vi.fn(async (_vars: { key: string; value: unknown }) => ({})),
}));
vi.mock('../Discovery/useModelIndex', () => ({ useModelIndex: () => state.index }));
vi.mock('@client/app/hooks/data/settings', () => ({
  useUpdateSettings: () => ({ mutateAsync: state.mutateAsync, isPending: false, error: null }),
}));
vi.mock('@tanstack/react-router', () => ({
  useBlocker: () => ({ status: 'idle' }),
  useRouter: () => ({ state: { location: { pathname: '/admin', search: {} } }, navigate: vi.fn() }),
}));

import AdminStringListSettingField from '../../AdminStringListSettingField';
import { SettingsDraftProvider } from '../../SettingsDraftProvider';
import { FreeTierApiBlockedModelsExtras } from './FreeTierApiBlockedModelsExtras';

const theme = extendTheme({ ...getThemeConfig() });
const setting = settingsMap.freeTierApiBlockedModels;
const renderField = (storedValue: string[], gateOff = false) =>
  render(
    <CssVarsProvider theme={theme}>
      <SettingsDraftProvider>
        <AdminStringListSettingField
          index={0}
          setting={setting}
          storedValue={storedValue}
          disabled={gateOff}
          renderBelowInput={draft => <FreeTierApiBlockedModelsExtras draft={draft} gateOff={gateOff} />}
        />
      </SettingsDraftProvider>
    </CssVarsProvider>
  );
const catalog = (...models: [id: string, name: string, status?: string][]) => ({
  data: {
    byId: new Map(models.map(([id, name, status = 'listed']) => [id, { id, name, status }])),
    truncated: false,
  },
  isLoading: false,
});
const input = () => screen.getByTestId('admin-setting-freeTierApiBlockedModels-input') as HTMLTextAreaElement;
const opusChip = () => screen.queryByTestId('free-tier-api-blocked-add-claude-opus');
const sonnetChip = () => screen.queryByTestId('free-tier-api-blocked-add-claude-sonnet');

beforeEach(() => {
  state.mutateAsync.mockClear();
  state.index = catalog(
    ['claude-fable-5', 'Claude Fable 5'],
    ['global.anthropic.claude-fable-5', 'Claude Fable 5'],
    ['claude-fable-5-1', 'Claude Fable 5.1'],
    ['claude-opus-5', 'Claude Opus 5'],
    ['claude-opus-3', 'Claude Opus 3', 'retired']
  );
});

describe('FreeTierApiBlockedModelsExtras', () => {
  it('adds a family to the draft, hides its chip, and saves the list', async () => {
    renderField(['claude-fable-*']);
    expect(opusChip()).toHaveAccessibleName('Block Claude Opus for free API use');

    await userEvent.click(opusChip()!);
    expect(input().value).toBe('claude-fable-*\nclaude-opus-*');
    expect(opusChip()).toBeNull();
    expect(sonnetChip()).toBeTruthy();
    expect(state.mutateAsync).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId('admin-save-confirm-btn'));
    await waitFor(() =>
      expect(state.mutateAsync).toHaveBeenCalledWith({
        key: 'freeTierApiBlockedModels',
        value: ['claude-fable-*', 'claude-opus-*'],
      })
    );
  });

  it('previews the unsaved draft, counting a Bedrock copy once and leaving retired models out', () => {
    renderField(['claude-fable-*']);
    expect(screen.getByTestId('free-tier-api-blocked-preview')).toHaveAttribute('aria-live', 'polite');
    const summary = () => screen.getByTestId('free-tier-api-blocked-summary');
    expect(summary()).toHaveTextContent('Blocks 2 models: Claude Fable 5, Claude Fable 5.1');

    fireEvent.change(input(), { target: { value: 'CLAUDE-opus-*' } });
    expect(summary()).toHaveTextContent('Blocks 1 model: Claude Opus 5');
    expect(opusChip()).toBeNull();
  });

  it('names eight models at most', () => {
    state.index = catalog(...Array.from({ length: 10 }, (_, i): [string, string] => [`gpt-${i}`, `GPT ${i}`]));
    renderField(['gpt-*']);
    expect(screen.getByTestId('free-tier-api-blocked-summary').textContent).toBe(
      'Blocks 10 models: GPT 0, GPT 1, GPT 2, GPT 3, GPT 4, GPT 5, GPT 6, GPT 7 and 2 more'
    );
  });

  it('flags a line that matches nothing without blocking the save', () => {
    renderField(['claude-fable-*']);
    fireEvent.change(input(), { target: { value: 'claude-fable-*\nclaude-next-*' } });
    expect(screen.getAllByTestId('free-tier-api-blocked-no-match').map(line => line.textContent)).toEqual([
      '"claude-next-*" matches no current model.',
    ]);
    expect(screen.getByTestId('admin-save-confirm-btn')).toBeEnabled();
  });

  it('says so when nothing is blocked', () => {
    renderField([]);
    expect(screen.getByTestId('free-tier-api-blocked-preview')).toHaveTextContent(
      'No models are blocked for free API use.'
    );
  });

  it('disables the field and chips while the gate is off, and names the gate', () => {
    renderField(['claude-fable-*'], true);
    expect(input()).toBeDisabled();
    expect(opusChip()).toBeDisabled();
    expect(screen.getByTestId('free-tier-api-blocked-preview')).toHaveTextContent(
      'Turn on the Free-Tier Model Gate to use this list.'
    );
    expect(screen.queryByTestId('free-tier-api-blocked-summary')).toBeNull();
  });

  it('shows progress while the models load, and only hides the preview when they fail', () => {
    state.index = { isLoading: true };
    const { unmount } = renderField(['claude-fable-*']);
    expect(screen.getByTestId('free-tier-api-blocked-preview')).toHaveTextContent('Checking models...');
    unmount();

    state.index = { isLoading: false };
    renderField(['claude-fable-*']);
    expect(screen.getByTestId('free-tier-api-blocked-preview')).toBeEmptyDOMElement();
    fireEvent.change(input(), { target: { value: 'gpt-7' } });
    expect(screen.getByTestId('admin-save-confirm-btn')).toBeEnabled();
  });
});
