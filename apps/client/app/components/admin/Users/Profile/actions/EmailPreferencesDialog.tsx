import React, { useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Checkbox, Stack } from '@mui/joy';
import { toast } from 'sonner';
import { EMAIL_CATEGORY_LABELS, type EmailCategory, type EmailPreferencesView } from '@bike4mind/common';
import { api } from '@client/app/contexts/ApiContext';
import {
  adminUserEmailPreferencesKey,
  useAdminUserEmailPreferences,
} from '@client/app/hooks/data/adminUserEmailPreferences';
import { ActionDialog, ADMIN_REASON_PRESETS, ChangePreview, undoAdminReason, useUndoToast } from '../../../shared';
import { adminUpdateErrorMessage } from './useAdminUserUpdate';
import type { ProfileDialogProps } from './profileActions';

type Change = { action: 'resubscribe' | 'unsubscribe'; categories: EmailCategory[]; global: boolean; reason: string };

const GLOBAL_KEY = 'global';

const summary = (view: EmailPreferencesView, cleared: ReadonlySet<string>): string => {
  const remaining = [
    ...(view.globalUnsubscribe && !cleared.has(GLOBAL_KEY) ? ['Unsubscribed from all'] : []),
    ...view.unsubscribedCategories.filter(category => !cleared.has(category)).map(c => EMAIL_CATEGORY_LABELS[c]),
  ];
  return remaining.length > 0 ? remaining.join(', ') : 'Nothing unsubscribed';
};

export const EmailPreferencesDialog: React.FC<ProfileDialogProps> = ({ user, onClose, onAudit }) => {
  const queryClient = useQueryClient();
  const showUndo = useUndoToast();
  const { data: view } = useAdminUserEmailPreferences(user.id);
  const [unchecked, setUnchecked] = useState<ReadonlySet<string>>(new Set());
  const mutation = useMutation({
    mutationFn: async (change: Change) =>
      (await api.post<unknown>(`/api/admin/users/${encodeURIComponent(user.id)}/email-preferences`, change)).data,
    onSuccess: () => queryClient.invalidateQueries({ queryKey: adminUserEmailPreferencesKey(user.id) }),
  });
  const post = async (change: Change) => {
    try {
      await mutation.mutateAsync(change);
    } catch (error) {
      toast.error(adminUpdateErrorMessage(error, 'Email preferences were not changed.'));
      throw error;
    }
  };

  const canClearGlobal = !!view && view.globalUnsubscribe && !view.suppression;
  const categories = view?.unsubscribedCategories ?? [];
  const toggle = (key: string) =>
    setUnchecked(previous => {
      const next = new Set(previous);
      if (!next.delete(key)) next.add(key);
      return next;
    });
  const checkedCategories = categories.filter(category => !unchecked.has(category));
  const clearGlobal = canClearGlobal && !unchecked.has(GLOBAL_KEY);
  const nothingChecked = checkedCategories.length === 0 && !clearGlobal;
  const cleared = new Set<string>([...checkedCategories, ...(clearGlobal ? [GLOBAL_KEY] : [])]);

  const handleConfirm = async (reason: string) => {
    await post({ action: 'resubscribe', categories: checkedCategories, global: clearGlobal, reason });
    onClose();
    showUndo({
      message: 'Email preferences reset.',
      onUndo: () =>
        post({
          action: 'unsubscribe',
          categories: checkedCategories,
          global: clearGlobal,
          reason: undoAdminReason(reason),
        }),
      onViewAudit: onAudit,
    });
  };

  const blockedReason = !view
    ? 'Loading email preferences'
    : nothingChecked
      ? 'Choose at least one to turn back on'
      : null;

  return (
    <ActionDialog
      open
      onClose={onClose}
      title="Reset email preferences"
      description="Choose what to turn back on. The user starts getting these emails again."
      reasonPresets={ADMIN_REASON_PRESETS.emailPreferences}
      confirmLabel="Reset email preferences"
      blockedReason={blockedReason}
      onConfirm={handleConfirm}
      data-testid="email-preferences-dialog"
    >
      {view && (
        <Stack gap={1.5}>
          <Stack gap={1}>
            {canClearGlobal && (
              <Checkbox
                label={'Clear "Unsubscribe from all"'}
                checked={!unchecked.has(GLOBAL_KEY)}
                onChange={() => toggle(GLOBAL_KEY)}
                slotProps={{ input: { 'data-testid': 'email-preferences-dialog-global-checkbox' } }}
              />
            )}
            {categories.map(category => (
              <Checkbox
                key={category}
                label={EMAIL_CATEGORY_LABELS[category]}
                checked={!unchecked.has(category)}
                onChange={() => toggle(category)}
                slotProps={{ input: { 'data-testid': `email-preferences-dialog-${category}-checkbox` } }}
              />
            ))}
          </Stack>
          <ChangePreview
            before={summary(view, new Set())}
            after={summary(view, cleared)}
            data-testid="email-preferences-dialog-preview"
          />
        </Stack>
      )}
    </ActionDialog>
  );
};
