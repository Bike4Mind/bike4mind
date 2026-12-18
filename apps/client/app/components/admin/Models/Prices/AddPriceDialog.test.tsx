import { describe, it, expect, vi, beforeEach } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import React from 'react';
import userEvent from '@testing-library/user-event';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';

const mocks = vi.hoisted(() => ({
  post: vi.fn(),
  textModels: [] as unknown[],
}));
vi.mock('@client/app/contexts/ApiContext', () => ({ api: { get: vi.fn(), post: mocks.post } }));
vi.mock('sonner', () => ({ toast: { success: vi.fn() } }));
vi.mock('@client/app/hooks/data/adminModels', () => ({
  LOOKUP_TRUNCATED_NOTICE: 'truncated',
  useAdminModelsOfType: (type: string) => ({
    data: { rows: type === 'text' ? mocks.textModels : [], truncated: false },
    isLoading: false,
    isError: false,
  }),
}));

import { rangeLabels } from './priceTiers';
import {
  AddPriceDialog,
  draftProblem,
  draftsFromPricing,
  tierPreview,
  toPricing,
  literalTopKey,
} from './AddPriceDialog';

const rates = (input: string, output: string) => ({ input, output });
const base = rates('2', '10');
const long = rates('4', '15');
const third = rates('8', '30');

describe('toPricing (save conversion)', () => {
  it('stores a single tier at key 0', () => {
    expect(toPricing([{ threshold: '', rates: base }])).toEqual({ '0': { input: 2e-6, output: 1e-5 } });
  });

  it('honors the key a seed already uses for a single tier', () => {
    expect(Object.keys(toPricing([{ threshold: '', rates: base }], 200000, 200000))).toEqual(['200000']);
  });

  it('keys two tiers at the boundary and the context window', () => {
    const pricing = toPricing(
      [
        { threshold: '', rates: base },
        { threshold: '272000', rates: long },
      ],
      1050000
    );
    expect(pricing).toEqual({
      '272000': { input: 2e-6, output: 1e-5 },
      '1050000': { input: 4e-6, output: 1.5e-5 },
    });
  });

  it('keys three tiers at each boundary, the last at the context window', () => {
    const pricing = toPricing(
      [
        { threshold: '', rates: base },
        { threshold: '128000', rates: long },
        { threshold: '272000', rates: third },
      ],
      1050000
    );
    expect(Object.keys(pricing)).toEqual(['128000', '272000', '1050000']);
    expect(pricing['272000']).toEqual({ input: 4e-6, output: 1.5e-5 });
    expect(pricing['1050000']).toEqual({ input: 8e-6, output: 3e-5 });
  });

  it('uses a top sentinel when the context window is unknown or not above the last tier', () => {
    const tiers = [
      { threshold: '', rates: base },
      { threshold: '272000', rates: long },
    ];
    expect(Object.keys(toPricing(tiers))).toEqual(['272000', '1000000000']);
    expect(Object.keys(toPricing(tiers, 272000))).toEqual(['272000', '1000000000']);
  });
});

describe('draftsFromPricing (prefill)', () => {
  it('round-trips an upper-bound ladder', () => {
    const tiers = [
      { threshold: '', rates: base },
      { threshold: '272000', rates: long },
    ];
    const loaded = draftsFromPricing(toPricing(tiers, 1050000));
    expect(loaded.legacy).toBe(false);
    expect(loaded.tiers).toEqual(tiers);
  });

  it('loads a single key as the base tier alone', () => {
    const loaded = draftsFromPricing({ '200000': { input: 3e-6, output: 15e-6 } });
    expect(loaded.tiers).toEqual([{ threshold: '', rates: rates('3', '15') }]);
  });

  it('loads a {0, N} ladder as lower bounds and flags it', () => {
    const loaded = draftsFromPricing({
      '0': { input: 2e-6, output: 1e-5 },
      '272000': { input: 4e-6, output: 1.5e-5 },
    });
    expect(loaded.legacy).toBe(true);
    expect(loaded.tiers).toEqual([
      { threshold: '', rates: base },
      { threshold: '272000', rates: long },
    ]);
  });
});

describe('range labels', () => {
  it('keeps the exact count when compacting would round', () => {
    expect(rangeLabels({ '199999': {}, '1050000': {} })).toEqual(['up to 199,999', 'above 199,999']);
    expect(rangeLabels({ '999999': {}, '2000000': {} })).toEqual(['up to 999,999', 'above 999,999']);
    expect(rangeLabels({ '272000': {}, '1050000': {} })).toEqual(['up to 272K', 'above 272K']);
  });
});

describe('tierPreview', () => {
  it('describes the resolved ranges', () => {
    const preview = tierPreview(
      [
        { threshold: '', rates: base },
        { threshold: '272000', rates: long },
      ],
      1050000
    );
    expect(preview).toBe(
      'Up to 272,000 tokens: $2.00 in / $10.00 out per 1M; above 272,000: $4.00 in / $15.00 out per 1M'
    );
  });

  it('says a single tier covers every prompt', () => {
    expect(tierPreview([{ threshold: '', rates: base }])).toBe('Every prompt: $2.00 in / $10.00 out per 1M');
  });
});

describe('draftProblem', () => {
  const two = (above: string) => [
    { threshold: '', rates: base },
    { threshold: above, rates: long },
  ];

  it('accepts increasing tiers', () => {
    expect(draftProblem(two('272000'), false)).toBeNull();
  });

  it('rejects a blank, non-numeric, zero or non-increasing threshold', () => {
    expect(draftProblem(two(''), false)).toContain('token count');
    expect(draftProblem(two('1.5'), false)).toContain('token count');
    expect(draftProblem(two('0'), false)).toContain('above the previous');
    expect(draftProblem([...two('272000'), { threshold: '272000', rates: third }], false)).toContain(
      'above the previous'
    );
  });

  it('reuses the literal top key only when the drafted boundaries match its lower keys', () => {
    expect(literalTopKey(two('200000'), [200000, 2097152])).toBe(2097152);
    expect(literalTopKey(two('300000'), [200000, 2097152])).toBeUndefined();
    expect(literalTopKey([{ threshold: '', rates: base }], [200000])).toBeUndefined();
  });
});

const appTheme = extendTheme({ ...getThemeConfig() });
const renderDialog = (presetModelId: string) =>
  render(
    <CssVarsProvider theme={appTheme}>
      <AddPriceDialog presetModelId={presetModelId} onClose={vi.fn()} onAdded={vi.fn()} />
    </CssVarsProvider>
  );

describe('AddPriceDialog', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.post.mockResolvedValue({ data: {} });
    mocks.textModels = [
      { id: 'plain', contextWindow: 1050000, price: null },
      {
        id: 'build-flat',
        contextWindow: 200000,
        price: { source: 'build', pricing: { '200000': { input: 3e-6, output: 15e-6 } } },
      },
      {
        id: 'build-tiered',
        contextWindow: 1048576,
        price: {
          source: 'build',
          pricing: { '200000': { input: 2e-6, output: 1e-5 }, '2097152': { input: 4e-6, output: 15e-6 } },
        },
      },
      {
        id: 'legacy',
        contextWindow: 1050000,
        price: {
          source: 'row',
          unit: 'per_token',
          pricing: { '0': { input: 2e-6, output: 1e-5 }, '272000': { input: 4e-6, output: 1.5e-5 } },
          effectiveFrom: '',
        },
      },
    ];
  });

  it('enters a tier as Above N tokens, previews it and saves upper-bound keys', async () => {
    renderDialog('plain');
    const dialog = await screen.findByTestId('add-price-dialog');
    expect(within(dialog).getByTestId('add-price-base-label')).toHaveTextContent('Base rate');
    expect(within(dialog).queryByTestId('add-price-threshold-0')).not.toBeInTheDocument();
    fireEvent.change(within(dialog).getByTestId('add-price-rate-0-input'), { target: { value: '2' } });
    fireEvent.change(within(dialog).getByTestId('add-price-rate-0-output'), { target: { value: '10' } });
    fireEvent.click(within(dialog).getByTestId('add-price-add-tier-btn'));
    fireEvent.change(within(dialog).getByTestId('add-price-threshold-1'), { target: { value: '272000' } });
    fireEvent.change(within(dialog).getByTestId('add-price-rate-1-input'), { target: { value: '4' } });
    fireEvent.change(within(dialog).getByTestId('add-price-rate-1-output'), { target: { value: '15' } });
    expect(within(dialog).getByTestId('add-price-preview')).toHaveTextContent('Up to 272,000 tokens: $2.00 in');
    fireEvent.change(within(dialog).getByTestId('add-price-dialog-reason-input'), { target: { value: 'price list' } });
    fireEvent.click(within(dialog).getByTestId('add-price-dialog-confirm-btn'));
    await waitFor(() => expect(mocks.post).toHaveBeenCalled());
    const body = mocks.post.mock.calls[0][1] as { pricing: Record<string, unknown> };
    expect(Object.keys(body.pricing)).toEqual(['272000', '1050000']);
  });

  const saveWithReason = async (dialog: HTMLElement) => {
    fireEvent.change(within(dialog).getByTestId('add-price-dialog-reason-input'), { target: { value: 'price list' } });
    fireEvent.click(within(dialog).getByTestId('add-price-dialog-confirm-btn'));
    await waitFor(() => expect(mocks.post).toHaveBeenCalled());
    return (mocks.post.mock.calls[0][1] as { pricing: Record<string, unknown> }).pricing;
  };

  it('keeps a build literal single key, and its top key when the prefill is unchanged', async () => {
    const flat = renderDialog('build-flat');
    expect(Object.keys(await saveWithReason(await screen.findByTestId('add-price-dialog')))).toEqual(['200000']);
    flat.unmount();
    vi.clearAllMocks();
    renderDialog('build-tiered');
    expect(Object.keys(await saveWithReason(await screen.findByTestId('add-price-dialog')))).toEqual([
      '200000',
      '2097152',
    ]);
  });

  it('keeps rates typed before a model is picked when the model has no price to prefill', async () => {
    renderDialog('');
    const dialog = await screen.findByTestId('add-price-dialog');
    fireEvent.change(within(dialog).getByTestId('add-price-rate-0-input'), { target: { value: '2' } });
    const input = within(dialog).getByTestId('add-price-model-input');
    await userEvent.click(input);
    await userEvent.type(input, 'plain');
    await userEvent.click(await screen.findByRole('option', { name: 'plain' }));
    expect(within(dialog).getByTestId('add-price-rate-0-input')).toHaveValue('2');
  });

  it('prefills a {0, N} row as lower bounds with a visible note', async () => {
    renderDialog('legacy');
    const dialog = await screen.findByTestId('add-price-dialog');
    expect(within(dialog).getByTestId('add-price-legacy-note')).toHaveTextContent('each range at the next tier up');
    expect(within(dialog).getByTestId('add-price-threshold-1')).toHaveValue('272000');
    expect(within(dialog).getByTestId('add-price-rate-0-input')).toHaveValue('2');
    expect(within(dialog).getByTestId('add-price-rate-1-input')).toHaveValue('4');
  });
});
