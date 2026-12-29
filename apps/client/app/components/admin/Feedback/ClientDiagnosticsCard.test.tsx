import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import type { FeedbackDiagnosticEntry } from '@bike4mind/common';
import { getThemeConfig } from '@client/app/utils/themes';
import ClientDiagnosticsCard from './ClientDiagnosticsCard';

const appTheme = extendTheme({ ...getThemeConfig() });

const renderCard = (diagnostics?: FeedbackDiagnosticEntry[]) =>
  render(
    <CssVarsProvider theme={appTheme}>
      <ClientDiagnosticsCard diagnostics={diagnostics} />
    </CssVarsProvider>
  );

const rows = () => screen.getAllByTestId('feedback-detail-diagnostic-entry').map(entry => entry.textContent);

describe('ClientDiagnosticsCard', () => {
  it('lists context first in the order sent, then errors newest first', () => {
    renderCard([
      { kind: 'app_error', at: 1000, message: 'spawn error: older' },
      { kind: 'failed_request', at: 3000, method: 'GET', route: '/api/x', status: 502 },
      { kind: 'app_error', at: 2000, message: 'spawn error: newer' },
      { kind: 'context', at: 4000, message: 'app_version: 1.8.0' },
      { kind: 'context', at: 4001, message: 'engine: anthropic' },
    ]);

    expect(rows()).toEqual([
      expect.stringMatching(/^Context - .*app_version: 1\.8\.0$/),
      expect.stringMatching(/^Context - .*engine: anthropic$/),
      expect.stringMatching(/^Failed request - .*GET \/api\/x -> 502$/),
      expect.stringMatching(/^App error - .*spawn error: newer$/),
      expect.stringMatching(/^App error - .*spawn error: older$/),
    ]);
  });

  it('shows the request behind an app error beside its message', () => {
    renderCard([
      { kind: 'app_error', at: 1, message: 'boom', method: 'POST', route: '/api/x', status: 500, requestId: 'req-1' },
    ]);

    expect(rows()[0]).toMatch(/boom - POST \/api\/x -> 500 \(request req-1\)$/);
  });

  it('shows a status even when no route came with it', () => {
    renderCard([{ kind: 'app_error', at: 1, message: 'boom', status: 500 }]);

    expect(rows()[0]).toMatch(/boom - -> 500$/);
  });
});
