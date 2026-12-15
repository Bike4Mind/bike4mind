import { useState } from 'react';
import { Alert, Box, FormControl, FormHelperText, FormLabel, Input, Option, Select, Stack, Typography } from '@mui/joy';
import { useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { LIFECYCLE_STATUSES, type AdminModelRow } from '@bike4mind/common';
import { api } from '@client/app/contexts/ApiContext';
import { ADMIN_MODELS_QUERY_KEY } from '@client/app/hooks/data/adminModels';
import { ADMIN_REASON_PRESETS, ActionDialog, ChangePreview } from '../../../shared';
import {
  LIFECYCLE_STATUS_PATH,
  STALE_REFERENCES_OUTDATED_QUERY_KEY,
  STALE_REFERENCES_QUERY_KEY,
  apiErrorMessage,
} from '../../Discovery/discoveryApi';
import { lifecycleWord } from '../../Discovery/discoveryCopy';
import { replacementBlockers } from '../../Discovery/modelLifecycleBulk';

const FIELDS = [
  ['status', 'Status'],
  ['deprecationDate', 'Deprecation date'],
  ['retirementDate', 'Retirement date'],
  ['replacedBy', 'Successor'],
] as const;

const isLifecycleChanged = (error: unknown): boolean => {
  const response = (error as { response?: { status?: number; data?: { code?: string } } } | null)?.response;
  return response?.status === 409 && response.data?.code === 'lifecycle-changed';
};

/**
 * Edits the lifecycle in force through the 'edit' action of the lifecycle route. The server writes the whole
 * lifecycle it is sent, so every field starts from what is in force and an emptied field is cleared. It also gets
 * the lifecycle this dialog opened with, and refuses the save if another admin changed it since.
 */
export function EditLifecycleDialog({ model, onClose }: { model: AdminModelRow; onClose: () => void }) {
  const { lifecycle } = model;
  const [status, setStatus] = useState<string>(lifecycle.status ?? '');
  const [deprecationDate, setDeprecationDate] = useState(lifecycle.deprecationDate ?? '');
  const [retirementDate, setRetirementDate] = useState(lifecycle.retirementDate ?? '');
  const [replacedBy, setReplacedBy] = useState(lifecycle.replacedBy ?? '');
  // Pinned at open: after a refresh the prop holds the newer lifecycle, which must not let this draft through.
  const [expected] = useState(() => Object.fromEntries(FIELDS.map(([field]) => [field, lifecycle[field] ?? null])));
  // Set only by a 409: the clauses a new successor missed, held until it is overruled or changed.
  const [blockers, setBlockers] = useState<string[] | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const queryClient = useQueryClient();
  const successor = replacedBy.trim();
  const knownStatus = LIFECYCLE_STATUSES.includes(status as (typeof LIFECYCLE_STATUSES)[number]);
  // A status outside this build's list still shows, so the admin sees what is saved, but it cannot be saved.
  const statuses: readonly string[] = status && !knownStatus ? [status, ...LIFECYCLE_STATUSES] : LIFECYCLE_STATUSES;
  const draft = { status, deprecationDate, retirementDate, replacedBy: successor };
  // An unchanged save would still write an operator row, which outranks every later discovery row.
  const changed = FIELDS.filter(([field]) => (lifecycle[field] ?? '') !== draft[field]);
  const shown = (field: (typeof FIELDS)[number][0], value: string | undefined) =>
    value ? (field === 'status' ? lifecycleWord(value) : value) : 'None';

  const save = async (reason: string) => {
    setFailure(null);
    try {
      await api.post(LIFECYCLE_STATUS_PATH, {
        modelId: model.id,
        action: 'edit',
        note: reason,
        status,
        deprecationDate: deprecationDate || null,
        retirementDate: retirementDate || null,
        replacedBy: successor || null,
        expected,
        ...(blockers ? { acknowledgeBlockers: true } : {}),
      });
    } catch (error) {
      const refused = replacementBlockers(error);
      if (refused) setBlockers(refused);
      else if (isLifecycleChanged(error)) {
        setFailure('Someone else changed this lifecycle. Close and reopen this dialog to see the new values.');
        void queryClient.invalidateQueries({ queryKey: ADMIN_MODELS_QUERY_KEY });
      } else setFailure(apiErrorMessage(error, 'Save failed'));
      throw error;
    }
    toast.success(`Lifecycle saved for ${model.name}`);
    void queryClient.invalidateQueries({ queryKey: ADMIN_MODELS_QUERY_KEY });
    // Same as an accept: a loaded report is only marked, since re-running it asks every provider.
    if (queryClient.getQueryData(STALE_REFERENCES_QUERY_KEY) !== undefined) {
      queryClient.setQueryData(STALE_REFERENCES_OUTDATED_QUERY_KEY, true);
    }
    onClose();
  };

  const dateField = (label: string, value: string, set: (next: string) => void, testId: string) => (
    <FormControl sx={{ flex: 1 }}>
      <FormLabel>{label}</FormLabel>
      <Input
        size="sm"
        type="date"
        value={value}
        onChange={event => set(event.target.value)}
        slotProps={{ input: { 'data-testid': testId } }}
      />
      <FormHelperText>Leave empty for no date.</FormHelperText>
    </FormControl>
  );

  return (
    <ActionDialog
      open
      onClose={onClose}
      title="Edit lifecycle"
      description={`Records the lifecycle of ${model.name}, effective now. Fields you empty are cleared. From then on, discovery can only suggest changes to it.`}
      blockedReason={!knownStatus ? 'Pick a status.' : changed.length === 0 ? 'Nothing changed.' : null}
      reasonPresets={ADMIN_REASON_PRESETS.modelLifecycleEdit}
      confirmLabel={blockers ? 'Save anyway' : 'Save'}
      onConfirm={save}
      data-testid="model-lifecycle-edit-dialog"
    >
      <Stack gap={1.5}>
        {changed.map(([field, label]) => (
          <ChangePreview
            key={field}
            before={`${label}: ${shown(field, lifecycle[field])}`}
            after={shown(field, draft[field])}
            data-testid={`model-lifecycle-edit-preview-${field}`}
          />
        ))}
        {failure && (
          <Alert color="danger" size="sm" data-testid="model-lifecycle-edit-error">
            {failure}
          </Alert>
        )}
        {blockers && (
          <Alert color="warning" size="sm" data-testid="model-lifecycle-edit-blockers">
            <Box>
              <Typography level="body-sm">Discovery would not apply {successor} on its own:</Typography>
              <Box component="ul" sx={{ my: 0.5, pl: 2.5 }}>
                {blockers.map(blocker => (
                  <li key={blocker}>
                    <Typography level="body-sm">{blocker}</Typography>
                  </li>
                ))}
              </Box>
              <Typography level="body-sm">Saving anyway records the override and these reasons in its note.</Typography>
            </Box>
          </Alert>
        )}
        <FormControl>
          <FormLabel>Status</FormLabel>
          <Select
            size="sm"
            value={status || null}
            placeholder="Pick a status"
            onChange={(_, value) => value && setStatus(value)}
            data-testid="model-lifecycle-edit-status"
          >
            {statuses.map(option => (
              <Option key={option} value={option}>
                {lifecycleWord(option)}
              </Option>
            ))}
          </Select>
        </FormControl>
        <Stack direction={{ xs: 'column', sm: 'row' }} gap={1.5}>
          {dateField('Deprecation date', deprecationDate, setDeprecationDate, 'model-lifecycle-edit-deprecation-date')}
          {dateField('Retirement date', retirementDate, setRetirementDate, 'model-lifecycle-edit-retirement-date')}
        </Stack>
        <FormControl>
          <FormLabel>Successor</FormLabel>
          <Input
            size="sm"
            value={replacedBy}
            onChange={event => {
              // The held blockers describe the previous successor.
              setBlockers(null);
              setReplacedBy(event.target.value);
            }}
            slotProps={{ input: { 'data-testid': 'model-lifecycle-edit-successor' } }}
          />
          <FormHelperText>
            {successor
              ? 'The model id users of this model move to.'
              : 'No successor: users of this model are not moved.'}
          </FormHelperText>
        </FormControl>
      </Stack>
    </ActionDialog>
  );
}
