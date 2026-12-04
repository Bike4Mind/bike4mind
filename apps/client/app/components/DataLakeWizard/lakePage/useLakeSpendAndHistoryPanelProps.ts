import { useState } from 'react';
import {
  serverRefusalMessage,
  useDataLakeSpend,
  useLakeConfigHistory,
  useUndoLakeConfigChange,
} from '@client/app/hooks/data/dataLakes';
import type { DataLakeSpendPanelProps } from '../DataLakeSpendPanel';
import type { LakeConfigHistorySectionProps } from '../LakeConfigHistorySection';

/**
 * The Spend tab's data, shared by the settings modal and the lake page's settings sheet. Read only while
 * `active`. `showTab` is derived at render, not effect-synced: a 403 removes the tab retroactively and the
 * host snaps back to Settings with no error paint.
 */
export function useLakeSpendPanelProps({
  lakeId,
  canViewSpend,
  active,
}: {
  lakeId: string | null;
  /** Presence (not value) of the lake's embeddingSpendMicroUsd: a zero-spend manageable lake shows the tab too. */
  canViewSpend: boolean;
  active: boolean;
}) {
  const [days, setDays] = useState<30 | 60 | 90>(30);
  const spend = useDataLakeSpend(lakeId, days, { enabled: canViewSpend && active });
  const panelProps: DataLakeSpendPanelProps = {
    summary: spend.data,
    days,
    onDaysChange: setDays,
    isLoading: spend.isLoading,
    isFetching: spend.isFetching,
    error: spend.isForbidden ? null : spend.error,
    onRefetch: () => spend.refetch(),
  };
  return { showTab: canViewSpend && !spend.isForbidden, panelProps };
}

/**
 * The History tab's data. The config history is manage-gated server-side, so the tab follows `canManage`
 * and retracts on a rejection, the same derive-at-render shape as Spend.
 */
export function useLakeHistoryPanelProps({
  lakeId,
  canManage,
  active,
}: {
  lakeId: string | null;
  canManage: boolean;
  active: boolean;
}) {
  const history = useLakeConfigHistory(lakeId, canManage && active);
  const undoChange = useUndoLakeConfigChange(lakeId);
  const panelProps: LakeConfigHistorySectionProps = {
    view: history.data,
    isLoading: history.isLoading,
    error: history.isForbidden ? null : history.error,
    onUndo: eventId =>
      undoChange.mutateAsync(eventId).catch((err: unknown) => {
        throw new Error(serverRefusalMessage(err) ?? 'Could not undo this change.');
      }),
  };
  return { showTab: canManage && !history.isForbidden, panelProps };
}
