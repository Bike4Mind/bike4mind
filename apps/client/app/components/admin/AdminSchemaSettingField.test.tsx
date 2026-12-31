import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, within } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';
import { settingsMap } from '@bike4mind/common';

const mutate = vi.fn();
const mutateAsync = vi.fn();
vi.mock('@client/app/hooks/data/dlqManagement', () => ({
  useDlqQueues: () => ({ data: [{ label: 'quest' }], isError: false }),
}));
const settingsMockState = vi.hoisted(() => ({ updateError: undefined as unknown }));
vi.mock('@client/app/hooks/data/settings', () => ({
  useUpdateSettings: () => ({ mutate, mutateAsync, isPending: false, error: settingsMockState.updateError }),
}));
vi.mock('@tanstack/react-router', () => ({
  useBlocker: () => ({ status: 'idle' }),
  useRouter: () => ({
    state: { location: { pathname: '/admin', search: { tab: 'admin-settings' } } },
    navigate: vi.fn(),
  }),
}));

import AdminSchemaSettingField from './AdminSchemaSettingField';
import { SettingsDraftProvider } from './SettingsDraftProvider';
import { STRUCTURED_SETTINGS } from './schemaSettingForm';

const appTheme = extendTheme({ ...getThemeConfig() });
type Key = 'abuseAssessmentConfig' | 'adminAiConfig' | 'autoContainmentConfig' | 'usagePatternSignalsConfig';

const fieldFor = (key: Key, storedValue: unknown) => (
  <AdminSchemaSettingField
    setting={settingsMap[key]}
    structured={STRUCTURED_SETTINGS[key]}
    storedValue={storedValue}
    index={0}
  />
);
const renderField = (key: Key, storedValue: unknown = settingsMap[key].defaultValue) =>
  render(
    <CssVarsProvider theme={appTheme}>
      <SettingsDraftProvider>{fieldFor(key, storedValue)}</SettingsDraftProvider>
    </CssVarsProvider>
  );

const byId = (id: string) => screen.getByTestId(id);
// A role query walks the whole field tree, which is large for adminAiConfig, so read the options
// straight from the listbox the open select controls.
const openOptions = (selectTestId: string) => {
  const listbox = document.getElementById(byId(selectTestId).getAttribute('aria-controls') ?? '');
  expect(listbox).not.toBeNull();
  return Array.from(listbox?.querySelectorAll<HTMLElement>('[role="option"]') ?? []);
};
const pick = (selectTestId: string, option: string) => {
  fireEvent.click(byId(selectTestId));
  const match = openOptions(selectTestId).filter(element => element.textContent === option);
  expect(match).toHaveLength(1);
  fireEvent.click(match[0]);
};
const type = (testId: string, value: string) => fireEvent.change(byId(testId), { target: { value } });

describe('AdminSchemaSettingField', () => {
  beforeEach(() => {
    mutate.mockReset();
    mutateAsync.mockReset();
    settingsMockState.updateError = undefined;
  });

  it('edits and saves per-queue DLQ modes through the existing setting', () => {
    renderField('adminAiConfig');
    pick('admin-setting-dlq-mode-quest', 'off');
    fireEvent.click(byId('admin-save-confirm-btn'));
    expect(mutateAsync).toHaveBeenCalledWith(
      expect.objectContaining({
        key: 'adminAiConfig',
        value: expect.objectContaining({ dlqQueueModes: { quest: 'off' } }),
      })
    );
  });

  it('renders a select for an enum, with None for a nullable one', () => {
    renderField('abuseAssessmentConfig');
    const model = byId('admin-setting-abuseAssessmentConfig-model-input');
    expect(model).toHaveTextContent('None');
    fireEvent.click(model);
    expect(openOptions('admin-setting-abuseAssessmentConfig-model-input').map(option => option.textContent)).toEqual([
      'None',
      'test-decisions',
      'gpt-6-luna',
      'jev-1.13.0',
      'jev-latest',
      'subq-snap-1.3',
      'subq-snap-latest',
    ]);
    expect(byId('admin-setting-abuseAssessmentConfig-model-field')).toHaveTextContent('Model');
  });

  it('renders mode as off/shadow/enforce without a None option', () => {
    renderField('autoContainmentConfig');
    fireEvent.click(byId('admin-setting-autoContainmentConfig-mode-input'));
    expect(openOptions('admin-setting-autoContainmentConfig-mode-input').map(option => option.textContent)).toEqual([
      'off',
      'shadow',
      'enforce',
    ]);
  });

  it('renders a number input with its range, default and help text', () => {
    renderField('abuseAssessmentConfig');
    const input = byId('admin-setting-abuseAssessmentConfig-maxConcurrency-input') as HTMLInputElement;
    expect(input.type).toBe('number');
    expect(input.value).toBe('2');
    expect(input.min).toBe('1');
    expect(input.max).toBe('10');
    expect(byId('admin-setting-abuseAssessmentConfig-maxConcurrency-hint')).toHaveTextContent(
      'Default 2. Whole number from 1 to 10.'
    );
    expect(byId('admin-setting-abuseAssessmentConfig-maxConcurrency-helper')).toHaveTextContent(
      'Provider calls in flight at once'
    );
  });

  it('renders a switch for a boolean', () => {
    renderField('abuseAssessmentConfig');
    const sweep = byId('admin-setting-abuseAssessmentConfig-sweepEnabled-input') as HTMLInputElement;
    expect(sweep.type).toBe('checkbox');
    expect(sweep.checked).toBe(false);
    fireEvent.click(sweep);
    expect(sweep.checked).toBe(true);
  });

  it('groups a nested object in a fieldset and edits it by path', () => {
    renderField('usagePatternSignalsConfig');
    const group = byId('admin-setting-usagePatternSignalsConfig-weights-group');
    expect(group.tagName).toBe('FIELDSET');
    expect(within(group).getByText('Signal weights')).toBeInTheDocument();

    type('admin-setting-usagePatternSignalsConfig-weights.creditPolling-input', '40');
    fireEvent.click(byId('admin-save-confirm-btn'));
    expect(mutateAsync.mock.calls[0][0].value.weights).toEqual({
      apiOnlyUsage: 25,
      regularCadence: 25,
      creditPolling: 40,
      quickApiKey: 25,
      scriptedGrantDrain: 50,
    });
  });

  it('resets a changed field to its default', () => {
    renderField('abuseAssessmentConfig', { ...settingsMap.abuseAssessmentConfig.defaultValue, maxCallsPerDay: 7 });
    const input = byId('admin-setting-abuseAssessmentConfig-maxCallsPerDay-input') as HTMLInputElement;
    expect(input.value).toBe('7');
    fireEvent.click(byId('admin-setting-abuseAssessmentConfig-maxCallsPerDay-reset-btn'));
    expect(input.value).toBe('100');
    expect(screen.queryByTestId('admin-setting-abuseAssessmentConfig-maxCallsPerDay-reset-btn')).toBeNull();
  });

  it('validates with the schema and blocks the save until fixed', () => {
    renderField('usagePatternSignalsConfig');
    const save = () => byId('admin-save-confirm-btn');

    type('admin-setting-usagePatternSignalsConfig-activeWindowHours-input', '9999');
    expect(byId('admin-setting-usagePatternSignalsConfig-activeWindowHours-helper')).toHaveTextContent(
      'Enter a whole number from 1 to 720.'
    );
    expect(save()).toBeDisabled();

    type('admin-setting-usagePatternSignalsConfig-activeWindowHours-input', '1.5');
    expect(byId('admin-setting-usagePatternSignalsConfig-activeWindowHours-helper')).toHaveTextContent(
      'Enter a whole number from 1 to 720.'
    );

    type('admin-setting-usagePatternSignalsConfig-activeWindowHours-input', '');
    expect(save()).toBeDisabled();

    type('admin-setting-usagePatternSignalsConfig-activeWindowHours-input', '12');
    expect(byId('admin-setting-usagePatternSignalsConfig-activeWindowHours-helper')).not.toHaveTextContent('Enter a');
    expect(save()).not.toBeDisabled();
    fireEvent.click(save());
    expect(mutateAsync).toHaveBeenCalledWith({
      key: 'usagePatternSignalsConfig',
      value: expect.objectContaining({ activeWindowHours: 12 }),
    });
  });

  it('confirms enforce mode before saving', () => {
    renderField('autoContainmentConfig');
    pick('admin-setting-autoContainmentConfig-mode-input', 'enforce');
    expect(byId('admin-setting-autoContainmentConfig-risk-alert')).toHaveTextContent('contains real accounts');

    fireEvent.click(byId('admin-save-confirm-btn'));
    expect(mutateAsync).not.toHaveBeenCalled();
    expect(byId('admin-settings-warning-dialog')).toHaveTextContent('suspended');

    fireEvent.click(byId('admin-settings-warning-cancel-btn'));
    expect(mutateAsync).not.toHaveBeenCalled();

    fireEvent.click(byId('admin-save-confirm-btn'));
    fireEvent.click(byId('admin-settings-warning-save-btn'));
    expect(mutateAsync).toHaveBeenCalledWith({
      key: 'autoContainmentConfig',
      value: expect.objectContaining({ mode: 'enforce' }),
    });
  });

  it('confirms turning on email domain blocking', () => {
    renderField('autoContainmentConfig');
    fireEvent.click(byId('admin-setting-autoContainmentConfig-blockEmailDomains-input'));
    expect(byId('admin-setting-autoContainmentConfig-risk-alert')).toHaveTextContent('blocks the whole domain');
    fireEvent.click(byId('admin-save-confirm-btn'));
    expect(byId('admin-settings-warning-dialog')).toBeInTheDocument();
    expect(mutateAsync).not.toHaveBeenCalled();
  });

  it('saves other edits without a confirm while enforce is already stored', () => {
    renderField('autoContainmentConfig', { ...settingsMap.autoContainmentConfig.defaultValue, mode: 'enforce' });
    expect(screen.queryByTestId('admin-setting-autoContainmentConfig-risk-alert')).toBeNull();
    type('admin-setting-autoContainmentConfig-maxPerHour-input', '3');
    fireEvent.click(byId('admin-save-confirm-btn'));
    expect(mutateAsync).toHaveBeenCalled();
  });

  it('throws outside a SettingsDraftProvider, since nothing else could save its edits', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(() =>
      render(<CssVarsProvider theme={appTheme}>{fieldFor('abuseAssessmentConfig', undefined)}</CssVarsProvider>)
    ).toThrow('AdminSchemaSettingField must be rendered inside a SettingsDraftProvider.');
    vi.mocked(console.error).mockRestore();
  });

  it('routes the enforce warning through the SaveBar confirm when staged', () => {
    renderField('autoContainmentConfig');
    pick('admin-setting-autoContainmentConfig-mode-input', 'enforce');
    expect(screen.queryByTestId('admin-setting-autoContainmentConfig-save-btn')).toBeNull();

    fireEvent.click(byId('admin-setting-autoContainmentConfig-blockEmailDomains-input'));

    fireEvent.click(byId('admin-save-confirm-btn'));
    const dialog = byId('admin-settings-warning-dialog');
    expect(within(dialog).getByText(/contains real accounts/)).toBeInTheDocument();
    expect(within(dialog).getByText(/blocks the whole domain/)).toBeInTheDocument();
    expect(mutateAsync).not.toHaveBeenCalled();

    fireEvent.click(byId('admin-settings-warning-save-btn'));
    expect(mutateAsync).toHaveBeenCalledWith({
      key: 'autoContainmentConfig',
      value: expect.objectContaining({ mode: 'enforce', blockEmailDomains: true }),
    });
  });

  it('blocks the staged SaveBar while a field is invalid', () => {
    renderField('abuseAssessmentConfig');
    type('admin-setting-abuseAssessmentConfig-dailyBudgetUsd-input', '5000');
    expect(byId('admin-save-bar')).toHaveTextContent('Fix the highlighted fields before saving.');
    expect(byId('admin-save-confirm-btn')).toBeDisabled();
  });

  it('evaluates staged warnings against the stored value at save time', () => {
    const { rerender } = renderField('autoContainmentConfig', {
      ...settingsMap.autoContainmentConfig.defaultValue,
      mode: 'enforce',
    });
    type('admin-setting-autoContainmentConfig-maxPerHour-input', '3');

    rerender(
      <CssVarsProvider theme={appTheme}>
        <SettingsDraftProvider>
          <AdminSchemaSettingField
            setting={settingsMap.autoContainmentConfig}
            structured={STRUCTURED_SETTINGS.autoContainmentConfig}
            storedValue={{ ...settingsMap.autoContainmentConfig.defaultValue, mode: 'shadow' }}
            index={0}
          />
        </SettingsDraftProvider>
      </CssVarsProvider>
    );

    expect(byId('admin-setting-autoContainmentConfig-mode-input')).toHaveTextContent('enforce');
    fireEvent.click(byId('admin-save-confirm-btn'));
    expect(byId('admin-settings-warning-dialog')).toHaveTextContent('contains real accounts');
    expect(mutateAsync).not.toHaveBeenCalled();
  });

  it('shows group validation errors after applying JSON', () => {
    renderField('usagePatternSignalsConfig');
    fireEvent.click(byId('admin-setting-usagePatternSignalsConfig-view-json-btn'));
    type(
      'admin-setting-usagePatternSignalsConfig-json-input',
      JSON.stringify({ ...settingsMap.usagePatternSignalsConfig.defaultValue, weights: null })
    );
    fireEvent.click(byId('admin-setting-usagePatternSignalsConfig-json-apply-btn'));
    expect(byId('admin-setting-usagePatternSignalsConfig-weights-group-error')).toBeInTheDocument();
  });

  it('fills schema defaults when applying partial JSON', () => {
    renderField('autoContainmentConfig');
    fireEvent.click(byId('admin-setting-autoContainmentConfig-view-json-btn'));
    type('admin-setting-autoContainmentConfig-json-input', '{"maxPerHour":3}');
    fireEvent.click(byId('admin-setting-autoContainmentConfig-json-apply-btn'));
    expect(byId('admin-setting-autoContainmentConfig-mode-input')).toHaveTextContent('shadow');
    expect(byId('admin-setting-autoContainmentConfig-minConfidence-input')).toHaveValue(0.9);
    expect(byId('admin-setting-autoContainmentConfig-maxPerHour-input')).toHaveValue(3);
  });

  it('edits the value as JSON and applies it to the form', () => {
    renderField('abuseAssessmentConfig');
    fireEvent.click(byId('admin-setting-abuseAssessmentConfig-view-json-btn'));
    const json = byId('admin-setting-abuseAssessmentConfig-json-input') as HTMLTextAreaElement;
    expect(JSON.parse(json.value)).toEqual(settingsMap.abuseAssessmentConfig.defaultValue);

    fireEvent.change(json, { target: { value: '{ not json' } });
    fireEvent.click(byId('admin-setting-abuseAssessmentConfig-json-apply-btn'));
    expect(byId('admin-setting-abuseAssessmentConfig-json-helper')).toHaveTextContent('Enter valid JSON');

    fireEvent.change(json, {
      target: { value: JSON.stringify({ ...settingsMap.abuseAssessmentConfig.defaultValue, maxConcurrency: 4 }) },
    });
    fireEvent.click(byId('admin-setting-abuseAssessmentConfig-json-apply-btn'));
    expect(screen.queryByTestId('admin-setting-abuseAssessmentConfig-json-dialog')).toBeNull();
    expect((byId('admin-setting-abuseAssessmentConfig-maxConcurrency-input') as HTMLInputElement).value).toBe('4');
  });

  it('reads a stored JSON string and shows a save error', () => {
    settingsMockState.updateError = new Error('Server refused the value');
    renderField('abuseAssessmentConfig', JSON.stringify({ dailyBudgetUsd: 3 }));
    expect((byId('admin-setting-abuseAssessmentConfig-dailyBudgetUsd-input') as HTMLInputElement).value).toBe('3');
    expect(byId('admin-setting-abuseAssessmentConfig-error')).toHaveTextContent('Server refused the value');
  });

  describe('adminAiConfig', () => {
    const mode = (feature: string) => `admin-setting-adminAiConfig-features.${feature}.mode-input`;

    it('renders each feature as a nested group with mode off by default, and no [object Object] hint', () => {
      const { container } = renderField('adminAiConfig');
      const hints = Array.from(container.querySelectorAll('[data-testid$="-hint"]'));
      expect(hints.length).toBeGreaterThan(0);
      expect(hints.some(hint => hint.textContent?.includes('{}'))).toBe(true);
      expect(container.innerHTML).not.toContain('[object Object]');
      const group = byId('admin-setting-adminAiConfig-features.feedbackTriage-group');
      expect(group.tagName).toBe('FIELDSET');
      expect(within(group).getByText('Feedback triage')).toBeInTheDocument();
      expect(byId(mode('abuseAssessment'))).toHaveTextContent('off');
      expect((byId('admin-setting-adminAiConfig-monthlyCapUsd-input') as HTMLInputElement).value).toBe('0');
    });

    it('edits a nested feature and resets it to its default', () => {
      renderField('adminAiConfig');
      const budget = 'admin-setting-adminAiConfig-features.dlqTriage.dailyBudgetUsd';
      type(`${budget}-input`, '2');
      expect((byId(`${budget}-input`) as HTMLInputElement).value).toBe('2');
      fireEvent.click(byId(`${budget}-reset-btn`));
      expect((byId(`${budget}-input`) as HTMLInputElement).value).toBe('0');
    });

    it('confirms moving a feature to act and raising the monthly cap from 0', () => {
      renderField('adminAiConfig');
      pick(mode('domainHold'), 'act');
      type('admin-setting-adminAiConfig-monthlyCapUsd-input', '25');

      fireEvent.click(byId('admin-save-confirm-btn'));
      expect(mutateAsync).not.toHaveBeenCalled();
      const dialog = byId('admin-settings-warning-dialog');
      expect(dialog).toHaveTextContent('Mode act lets domainHold apply');
      expect(dialog).toHaveTextContent('A monthly cap above $0');

      fireEvent.click(byId('admin-settings-warning-save-btn'));
      const saved = mutateAsync.mock.calls[0][0].value;
      expect(saved.monthlyCapUsd).toBe(25);
      expect(saved.features.domainHold.mode).toBe('act');
      expect(saved.features.abuseAssessment.mode).toBe('off');
    });

    it('saves without a confirm when act and the cap are already stored', () => {
      const stored = settingsMap.adminAiConfig.defaultValue;
      renderField('adminAiConfig', {
        ...stored,
        monthlyCapUsd: 10,
        features: { ...stored.features, domainHold: { ...stored.features.domainHold, mode: 'act' } },
      });
      type('admin-setting-adminAiConfig-monthlyCapUsd-input', '20');
      fireEvent.click(byId('admin-save-confirm-btn'));
      expect(mutateAsync).toHaveBeenCalled();
    });
  });
});
