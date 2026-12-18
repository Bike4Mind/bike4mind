import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import type { WeeklySendSlot } from '@bike4mind/common';
import { getThemeConfig } from '@client/app/utils/themes';
import { UndoToastProvider } from '../shared/UndoToast';
import { WeeklySlotCard } from './WeeklySlotCard';

type MutateOptions = { onSuccess?: (result: unknown) => void; onError?: (error: unknown) => void };

const m = vi.hoisted(() => ({
  state: undefined as Record<string, unknown> | undefined,
  isLoading: false,
  isError: false,
  missingPermission: null as string | null,
  mutate: vi.fn(),
  mutateAsync: vi.fn(),
  result: { slot: null, nextOccurrence: null, moved: [], skipped: [] } as Record<string, unknown>,
}));

vi.mock('@client/app/hooks/data/emailMarketing', () => ({
  useEmailWeeklySlot: () => ({
    data: m.state,
    isLoading: m.isLoading,
    isError: m.isError,
    refetch: vi.fn(),
    isRefetching: false,
  }),
  useUpdateEmailWeeklySlot: () => ({ mutate: m.mutate, mutateAsync: m.mutateAsync, isPending: false }),
}));
vi.mock('../shared/MissingPermission', () => ({
  AdminPermissionAction: ({ children }: { children: (disabled: boolean) => React.ReactElement }) =>
    children(m.missingPermission !== null),
}));

const appTheme = extendTheme({ ...getThemeConfig() });
const renderCard = () =>
  render(
    <CssVarsProvider theme={appTheme}>
      <UndoToastProvider>
        <WeeklySlotCard />
      </UndoToastProvider>
    </CssVarsProvider>
  );

const tuesday9: WeeklySendSlot = { weekday: 'tuesday', time: '09:00', timeZone: 'America/Chicago' };
const onSlot = { id: 'job-1', name: 'Week 51', scheduledAt: '2026-12-22T15:00:00.000Z', onSlot: true };
const custom = { id: 'job-2', name: 'Holiday hours', scheduledAt: '2026-12-24T14:00:00.000Z', onSlot: false };

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-18T18:00:00Z'));
  m.isLoading = false;
  m.isError = false;
  m.missingPermission = null;
  m.state = { slot: tuesday9, nextOccurrence: '2026-12-22T15:00:00.000Z', scheduledCampaigns: [onSlot, custom] };
  m.mutate.mockImplementation((_input: unknown, options?: MutateOptions) => options?.onSuccess?.(m.result));
});

afterEach(() => {
  vi.useRealTimers();
});

describe('WeeklySlotCard', () => {
  it('says there is no slot and offers to set one', () => {
    m.state = { slot: null, nextOccurrence: null, scheduledCampaigns: [] };
    renderCard();

    expect(screen.getByTestId('email-weekly-slot-empty')).toHaveTextContent(
      'No weekly slot. When you schedule a campaign, the time starts one hour from now.'
    );
    expect(screen.getByTestId('email-weekly-slot-edit-btn')).toHaveTextContent('Set weekly slot');
  });

  it('describes a set slot and its next occurrence', () => {
    renderCard();

    expect(screen.getByTestId('email-weekly-slot-summary')).toHaveTextContent(
      'Tuesdays at 9:00 AM, Central Time (America/Chicago)'
    );
    expect(screen.getByText(/Next slot: Tue, Dec 22, 2026, 9:00 AM CST\./)).toBeInTheDocument();
    expect(screen.getByTestId('email-weekly-slot-edit-btn')).toHaveTextContent('Change slot');
  });

  it('disables the change button without the settings permission', () => {
    m.missingPermission = 'missing';
    renderCard();

    expect(screen.getByTestId('email-weekly-slot-edit-btn')).toBeDisabled();
  });

  it('shows an error with a retry when the slot cannot load', () => {
    m.state = undefined;
    m.isError = true;
    renderCard();

    expect(screen.getByText('Could not load the weekly send slot.')).toBeInTheDocument();
  });
});

describe('WeeklySlotDialog', () => {
  const openDialog = () => {
    renderCard();
    fireEvent.click(screen.getByTestId('email-weekly-slot-edit-btn'));
    return screen.getByTestId('email-weekly-slot-dialog');
  };
  const chooseWednesday = () => {
    fireEvent.click(within(screen.getByTestId('email-weekly-slot-weekday')).getByRole('combobox'));
    fireEvent.click(screen.getByRole('option', { name: 'Wednesday' }));
  };

  it('keeps Save disabled until the slot changes', () => {
    openDialog();

    expect(screen.getByTestId('email-weekly-slot-save-btn')).toBeDisabled();
    expect(screen.queryByTestId('email-weekly-slot-move-list')).toBeNull();
  });

  it('previews moving the campaigns on the old slot and leaves custom times alone', () => {
    openDialog();
    chooseWednesday();

    expect(screen.getByTestId('email-weekly-slot-move-list')).toHaveTextContent('Week 51');
    expect(
      screen.getByRole('listitem', { name: /Week 51: from Tue, Dec 22, 9:00 AM CST to Wed, Dec 23, 9:00 AM CST/ })
    ).toBeInTheDocument();
    expect(screen.getByTestId('email-weekly-slot-custom-note')).toHaveTextContent(
      '1 campaign has a custom time and stays as scheduled: Holiday hours (Thu, Dec 24, 8:00 AM CST).'
    );

    expect(screen.getByTestId('email-weekly-slot-save-btn')).toHaveTextContent('Save and move 1 campaign');
    fireEvent.click(screen.getByTestId('email-weekly-slot-save-btn'));

    expect(m.mutate).toHaveBeenCalledWith(
      { slot: { ...tuesday9, weekday: 'wednesday' }, moveCampaignIds: ['job-1'] },
      expect.anything()
    );
  });

  it('saves the slot alone when the move is unticked', () => {
    openDialog();
    chooseWednesday();
    fireEvent.click(screen.getByTestId('email-weekly-slot-move'));

    expect(screen.getByTestId('email-weekly-slot-save-btn')).toHaveTextContent('Save slot');
    expect(screen.queryByTestId('email-weekly-slot-move-list')).toBeNull();
    fireEvent.click(screen.getByTestId('email-weekly-slot-save-btn'));

    expect(m.mutate).toHaveBeenCalledWith(
      { slot: { ...tuesday9, weekday: 'wednesday' }, moveCampaignIds: [] },
      expect.anything()
    );
  });

  it('reports a partial move in the toast', () => {
    m.result = {
      slot: tuesday9,
      nextOccurrence: null,
      moved: [onSlot],
      skipped: [{ id: 'job-3', reason: 'changed' }],
    };
    openDialog();
    chooseWednesday();
    fireEvent.click(screen.getByTestId('email-weekly-slot-save-btn'));

    expect(
      screen.getByText('Weekly send slot saved. Moved 1 of 2 campaigns; 1 had already started sending or changed.')
    ).toBeInTheDocument();
  });

  it('removes the slot at once and offers Undo', () => {
    openDialog();
    fireEvent.click(screen.getByTestId('email-weekly-slot-remove-btn'));

    expect(m.mutate).toHaveBeenCalledWith({ slot: null }, expect.anything());
    expect(screen.getByText('Weekly send slot removed.')).toBeInTheDocument();
    m.mutateAsync.mockResolvedValue(undefined);
    fireEvent.click(screen.getByTestId('undo-toast-undo-btn'));
    expect(m.mutateAsync).toHaveBeenCalledWith({ slot: tuesday9 });
  });

  it('shows a server error and stays open', () => {
    m.mutate.mockImplementation((_input: unknown, options?: MutateOptions) =>
      options?.onError?.(new Error('Unknown time zone'))
    );
    openDialog();
    chooseWednesday();
    fireEvent.click(screen.getByTestId('email-weekly-slot-save-btn'));

    expect(screen.getByTestId('email-weekly-slot-error')).toHaveTextContent('Unknown time zone');
    expect(screen.getByTestId('email-weekly-slot-dialog')).toBeInTheDocument();
  });
});
