import { useState } from 'react';
import { Alert, Box, FormControl, FormHelperText, FormLabel, Input, Option, Select, Stack, Typography } from '@mui/joy';
import { useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { LIFECYCLE_STATUSES, type AdminModelRow } from '@bike4mind/common';
import { api } from '@client/app/contexts/ApiContext';
import { ADMIN_MODELS_QUERY_KEY } from '@client/app/hooks/data/adminModels';
import { ADMIN_REASON_PRESETS, ActionDialog, ChangePreview } from '../../../shared';
import { LIFECYCLE_QUEUE_QUERY_KEY, LIFECYCLE_STATUS_PATH, apiErrorMessage } from '../../Discovery/discoveryApi';
import { lifecycleWord } from '../../Discovery/discoveryCopy';
import { replacementBlockers } from '../../Discovery/modelLifecycleBulk';

/**
 * Edits the lifecycle in force through the 'edit' action of the lifecycle route. The server writes the whole
 * lifecycle it is sent, so every field starts from what is in force and an emptied field is cleared.
 */
export function EditLifecycleDialog({ model, onClose }: { model: AdminModelRow; onClose: () => void }) {
  const { lifecycle } = model;
  const [status, setStatus] = useState(lifecycle.status ?? 'active');
  const [deprecationDate, setDeprecationDate] = useState(lifecycle.deprecationDate ?? '');
  const [retirementDate, setRetirementDate] = useState(lifecycle.retirementDate ?? '');
  const [replacedBy, setReplacedBy] = useState(lifecycle.replacedBy ?? '');
  // Set only by a 409: the clauses a new successor missed, held until it is overruled or changed.
  const [blockers, setBlockers] = useState<string[] | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const queryClient = useQueryClient();
  const successor = replacedBy.trim();
  // A status outside this build's list still shows, so the admin sees what is saved.
  const statuses: readonly string[] = LIFECYCLE_STATUSES.includes(status as (typeof LIFECYCLE_STATUSES)[number])
    ? LIFECYCLE_STATUSES
    : [status, ...LIFECYCLE_STATUSES];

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
        ...(blockers ? { acknowledgeBlockers: true } : {}),
      });
    } catch (error) {
      const refused = replacementBlockers(error);
      if (refused) setBlockers(refused);
      else setFailure(apiErrorMessage(error, 'Save failed'));
      throw error;
    }
    toast.success(`Lifecycle saved for ${model.name}`);
    void queryClient.invalidateQueries({ queryKey: ADMIN_MODELS_QUERY_KEY });
    void queryClient.invalidateQueries({ queryKey: LIFECYCLE_QUEUE_QUERY_KEY });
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
      description={`Records the lifecycle of ${model.name}, effective now. Fields you empty are cleared.`}
      reasonPresets={ADMIN_REASON_PRESETS.modelLifecycleEdit}
      confirmLabel={blockers ? 'Save anyway' : 'Save'}
      onConfirm={save}
      data-testid="model-lifecycle-edit-dialog"
    >
      <Stack gap={1.5}>
        <ChangePreview
          before={lifecycleWord(lifecycle.status ?? 'active')}
          after={lifecycleWord(status)}
          data-testid="model-lifecycle-edit-preview"
        />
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
            value={status}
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
