import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { describe, it, expect, vi } from 'vitest';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';
import type { FormState } from '../../types/agentForm';

vi.mock('../../hooks/useAccessibleModels', () => ({
  useAccessibleModels: () => ({
    accessibleTextModels: [
      { id: 'flagged', name: 'Flagged', backend: 'anthropic', acceptsSamplingParams: false },
      { id: 'plain', name: 'Plain', backend: 'openai' },
    ],
    accessibleImageModels: [],
  }),
}));

import ModelConfigSection from './ModelConfigSection';

const appTheme = extendTheme({ ...getThemeConfig() });
const TestWrapper = ({ children }: { children: React.ReactNode }) => (
  <CssVarsProvider theme={appTheme}>{children}</CssVarsProvider>
);

const renderSection = (preferredModel: string) => {
  const onTemperatureChange = vi.fn();
  render(
    <ModelConfigSection
      formState={{ preferredModel, preferredImageModel: '', temperature: 0.4, maxTokens: 4096 } as FormState}
      onModelChange={vi.fn()}
      onImageModelChange={vi.fn()}
      onTemperatureChange={onTemperatureChange}
      onMaxTokensChange={vi.fn()}
    />,
    { wrapper: TestWrapper }
  );
  const input = screen.getByTestId('model-config-temperature-input').querySelector('input')!;
  return { input, onTemperatureChange };
};

describe('ModelConfigSection temperature', () => {
  it('is disabled and empty with an explanation for a default-sampling model', async () => {
    const { input, onTemperatureChange } = renderSection('flagged');

    expect(input).toBeDisabled();
    expect(input.value).toBe('');
    expect(input).toHaveAttribute('placeholder', 'Default');
    expect(onTemperatureChange).not.toHaveBeenCalled();

    fireEvent.mouseOver(screen.getByTestId('model-config-temperature-tooltip'));
    expect(await screen.findByRole('tooltip')).toHaveTextContent(
      "This model uses its default sampling, so temperature doesn't apply. Your setting is kept for models that use it."
    );
  });

  it.each(['plain', ''])('stays enabled with the stored value for model "%s"', preferredModel => {
    const { input } = renderSection(preferredModel);

    expect(input).toBeEnabled();
    expect(input.value).toBe('0.4');
    expect(screen.queryByTestId('model-config-temperature-tooltip')).toBeNull();
  });
});
