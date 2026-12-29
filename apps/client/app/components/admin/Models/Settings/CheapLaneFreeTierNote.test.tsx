import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, fireEvent } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import type { AdminModelRow } from '@bike4mind/common';
import { getThemeConfig } from '@client/app/utils/themes';

const state = vi.hoisted(() => ({
  rows: [] as unknown[],
  navigate: vi.fn(),
  fetchAll: vi.fn(),
}));

vi.mock('@client/app/hooks/data/adminModels', () => ({
  ADMIN_MODELS_QUERY_KEY: ['admin', 'models'],
  fetchAllAdminModels: state.fetchAll,
}));
vi.mock('@tanstack/react-router', () => ({ useRouter: () => ({ navigate: state.navigate }) }));

import {
  CHEAP_LANE_HELP_TEXT,
  CHEAP_LANE_POINTER_LINK,
  CheapLaneFreeTierNote,
  toCheapLaneCatalogEntry,
} from './CheapLaneFreeTierNote';

// Fixture rows: no production model id is under test.
const perToken = (usdPer1M: number) => usdPer1M / 1_000_000;
const row = (id: string, type: string, outputUsdPer1M?: number): AdminModelRow =>
  ({
    id,
    type,
    freeToRun: false,
    price:
      outputUsdPer1M === undefined
        ? null
        : {
            source: 'build',
            pricing: { '1000000': { input: perToken(outputUsdPer1M / 5), output: perToken(outputUsdPer1M) } },
          },
  }) as unknown as AdminModelRow;

const theme = extendTheme({ ...getThemeConfig() });
const renderNote = (stored: Record<string, unknown>) =>
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <CssVarsProvider theme={theme}>
        <CheapLaneFreeTierNote stored={new Map(Object.entries(stored))} />
      </CssVarsProvider>
    </QueryClientProvider>
  );

beforeEach(() => {
  state.navigate.mockReset();
  state.fetchAll.mockReset();
  state.fetchAll.mockImplementation(async () => ({ rows: state.rows, truncated: false }));
  state.rows = [row('fixture-cheap', 'text', 0.5), row('fixture-pricey', 'text', 40), row('fixture-voice', 'image')];
});

describe('CheapLaneFreeTierNote', () => {
  it('explains how the list connects to the cheap lane and links to its settings by name', () => {
    renderNote({ cheapLaneEnabled: 'false' });

    expect(screen.getByTestId('models-settings-cheap-lane-help')).toHaveTextContent(CHEAP_LANE_HELP_TEXT);
    const link = screen.getByRole('link', { name: CHEAP_LANE_POINTER_LINK });
    expect(link).toHaveAttribute('href', expect.stringContaining('setting=cheapLaneEnabled'));
    fireEvent.click(link);
    expect(state.navigate).toHaveBeenCalledWith({ href: expect.stringContaining('setting=cheapLaneEnabled') });
  });

  it('shows no per-model chips and reads no catalog while Cheap Lane is off', () => {
    renderNote({ cheapLaneEnabled: 'false', freeTierAllowedModels: JSON.stringify(['fixture-cheap']) });

    expect(screen.queryByTestId('models-settings-cheap-lane-models')).toBeNull();
    expect(state.fetchAll).not.toHaveBeenCalled();
  });

  it('explains why the lane stays inactive while the daily ceiling is 0', () => {
    renderNote({
      cheapLaneEnabled: 'true',
      cheapLaneDailySpendCapCredits: '0',
      freeTierAllowedModels: JSON.stringify(['fixture-cheap']),
    });

    expect(screen.getByText(/Cheap Lane is off while its Daily Credit Ceiling is 0/)).toBeInTheDocument();
    expect(screen.queryByTestId('models-settings-cheap-lane-models')).toBeNull();
    expect(state.fetchAll).not.toHaveBeenCalled();
  });

  it('marks each listed model in the lane, a media model, over the ceiling, or not in the catalog', async () => {
    renderNote({
      cheapLaneEnabled: 'true',
      cheapLaneDailySpendCapCredits: '1000',
      cheapLaneMaxOutputUsdPer1M: '3',
      freeTierAllowedModels: JSON.stringify(['fixture-cheap', 'fixture-pricey', 'fixture-voice', 'fixture-gone']),
    });

    await waitFor(() => expect(screen.getByTestId('models-settings-cheap-lane-chip-fixture-cheap')).toBeTruthy());
    expect(screen.getByTestId('models-settings-cheap-lane-chip-fixture-cheap')).toHaveTextContent('In cheap lane');
    expect(screen.getByTestId('models-settings-cheap-lane-chip-fixture-voice')).toHaveTextContent('Media model');
    expect(screen.getByTestId('models-settings-cheap-lane-chip-fixture-pricey')).toHaveTextContent(
      'Over price ceiling ($40 > $3 per 1M out)'
    );
    expect(screen.getByTestId('models-settings-cheap-lane-chip-fixture-gone')).toHaveTextContent('Not in catalog');
  });

  it.each([undefined, '', -1])(
    'uses the ceiling default for a stored value of %j',
    async cheapLaneMaxOutputUsdPer1M => {
      renderNote({
        cheapLaneEnabled: 'true',
        cheapLaneDailySpendCapCredits: '1000',
        cheapLaneMaxOutputUsdPer1M,
        freeTierAllowedModels: JSON.stringify(['fixture-pricey']),
      });

      await waitFor(() =>
        expect(screen.getByTestId('models-settings-cheap-lane-chip-fixture-pricey')).toHaveTextContent(
          /Over price ceiling/
        )
      );
    }
  );
});

describe('toCheapLaneCatalogEntry', () => {
  it('ignores a per-image or per-minute price, which is not an output token price', () => {
    const imagePriced = {
      ...row('fixture-image', 'image'),
      price: { source: 'row', unit: 'per_image', pricing: { '0': { input: 0, output: 0.04 } }, effectiveFrom: '' },
    } as unknown as AdminModelRow;
    expect(toCheapLaneCatalogEntry(imagePriced).pricing).toBeNull();
  });
});
