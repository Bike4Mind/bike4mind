import { useState } from 'react';
import { FormControl, FormHelperText, FormLabel, Input, Option, Select, Stack } from '@mui/joy';
import { toast } from 'sonner';
import { COMPONENT_VISIBILITIES, PUBLIC_SLUG_PATTERN, type ComponentVisibility } from '@bike4mind/common/status';
import {
  classifyStatusWriteError,
  useStatusWrite,
  type StatusComponentRow,
} from '@client/app/hooks/data/adminStatusPage';
import { ActionDialog } from '../shared';
import { ADMIN_REASON_PRESETS } from '../shared/adminReason';
import { PublicTextEditor, usePublicTextCheck } from './PublicTextEditor';
import { announceWrite } from './announceWrite';

const VISIBILITY_LABELS: Record<ComponentVisibility, string> = {
  public: 'Public',
  admin: 'Admins only',
  hidden: 'Hidden',
};

export function EditComponentDialog({ component, onClose }: { component: StatusComponentRow; onClose: () => void }) {
  const write = useStatusWrite();
  const [name, setName] = useState(component.name);
  const [description, setDescription] = useState(component.description ?? '');
  const [order, setOrder] = useState(String(component.order));
  const [visibility, setVisibility] = useState<ComponentVisibility>(component.visibility);
  const [publicSlug, setPublicSlug] = useState(component.publicSlug);
  const [fail, setFail] = useState(String(component.hysteresis?.fail ?? ''));
  const [recover, setRecover] = useState(String(component.hysteresis?.recover ?? ''));

  const nameCheck = usePublicTextCheck('label', name, 'standard');
  const descriptionCheck = usePublicTextCheck('componentDescription', description, 'standard', { optional: true });

  const orderValue = Number(order);
  const failValue = Number(fail);
  const recoverValue = Number(recover);
  const hysteresisSet = fail !== '' || recover !== '';
  const hysteresisChanged =
    hysteresisSet && (failValue !== component.hysteresis?.fail || recoverValue !== component.hysteresis?.recover);

  const patch: Record<string, unknown> = {
    ...(name !== component.name ? { name } : {}),
    ...(description !== (component.description ?? '') ? { description } : {}),
    ...(order !== String(component.order) ? { order: orderValue } : {}),
    ...(visibility !== component.visibility ? { visibility } : {}),
    ...(publicSlug !== component.publicSlug ? { publicSlug } : {}),
    ...(hysteresisChanged ? { hysteresis: { fail: failValue, recover: recoverValue } } : {}),
  };

  const invalid =
    (!Number.isInteger(orderValue) || orderValue < 0 ? 'Order is a whole number from 0.' : null) ??
    (!PUBLIC_SLUG_PATTERN.test(publicSlug)
      ? 'The public slug starts with a letter and uses 3 to 41 lowercase letters, digits or dashes.'
      : null) ??
    (hysteresisSet && !(Number.isInteger(failValue) && Number.isInteger(recoverValue) && fail !== '' && recover !== '')
      ? 'Set both hysteresis counts.'
      : null) ??
    (hysteresisSet && [failValue, recoverValue].some(count => count < 1 || count > 10)
      ? 'Hysteresis counts are from 1 to 10.'
      : null);
  const blockedReason =
    invalid ??
    (Object.keys(patch).length === 0 ? 'Change at least one field.' : null) ??
    ('name' in patch ? nameCheck.blockedReason : null) ??
    ('description' in patch ? descriptionCheck.blockedReason : null);

  const confirm = async (reason: string) => {
    const acknowledgedWarnings = [...nameCheck.acknowledged, ...descriptionCheck.acknowledged];
    try {
      const response = await write.mutateAsync({
        method: 'PATCH',
        path: `/components/${component.publicSlug}`,
        body: {
          version: component.version,
          reason,
          ...patch,
          ...(acknowledgedWarnings.length > 0 ? { acknowledgedWarnings } : {}),
        },
      });
      announceWrite(response, 'Component saved');
      onClose();
    } catch (error) {
      const failure = classifyStatusWriteError(error);
      if (failure.kind === 'text_warnings') {
        (failure.field === 'componentDescription' ? descriptionCheck : nameCheck).addServerWarnings(failure.warnings);
      }
      if (failure.kind !== 'cancelled') toast.error(failure.message);
      throw error;
    }
  };

  return (
    <ActionDialog
      open
      onClose={onClose}
      title="Edit component"
      description="Name, description and order are public once the component is visible."
      reasonPresets={ADMIN_REASON_PRESETS.statusComponentEdit}
      confirmLabel="Save component"
      onConfirm={confirm}
      blockedReason={blockedReason}
      data-testid="status-edit-component-dialog"
    >
      <Stack gap={1.5}>
        <PublicTextEditor
          label="Name"
          value={name}
          onChange={setName}
          check={nameCheck}
          data-testid="status-edit-name"
        />
        <PublicTextEditor
          label="Description"
          value={description}
          onChange={setDescription}
          check={descriptionCheck}
          multiline
          rows={2}
          data-testid="status-edit-description"
        />
        <Stack direction="row" gap={1.5} flexWrap="wrap">
          <FormControl sx={{ flex: '1 1 200px' }}>
            <FormLabel>Visibility</FormLabel>
            <Select
              value={visibility}
              onChange={(_, next) => next && setVisibility(next)}
              slotProps={{ button: { 'data-testid': 'status-edit-visibility' } }}
            >
              {COMPONENT_VISIBILITIES.map(option => (
                <Option key={option} value={option}>
                  {VISIBILITY_LABELS[option]}
                </Option>
              ))}
            </Select>
          </FormControl>
          <FormControl sx={{ flex: '1 1 120px' }}>
            <FormLabel>Order</FormLabel>
            <Input
              type="number"
              value={order}
              onChange={event => setOrder(event.target.value)}
              slotProps={{ input: { 'data-testid': 'status-edit-order' } }}
            />
          </FormControl>
        </Stack>
        <FormControl>
          <FormLabel>Public slug</FormLabel>
          <Input
            value={publicSlug}
            onChange={event => setPublicSlug(event.target.value)}
            slotProps={{ input: { 'data-testid': 'status-edit-slug' } }}
          />
          <FormHelperText>
            Changing it changes the address of every public file that names this component.
          </FormHelperText>
        </FormControl>
        <Stack direction="row" gap={1.5} flexWrap="wrap">
          <FormControl sx={{ flex: '1 1 160px' }}>
            <FormLabel>Failures before it shows down</FormLabel>
            <Input
              type="number"
              value={fail}
              onChange={event => setFail(event.target.value)}
              slotProps={{ input: { 'data-testid': 'status-edit-hysteresis-fail' } }}
            />
          </FormControl>
          <FormControl sx={{ flex: '1 1 160px' }}>
            <FormLabel>Passes before it recovers</FormLabel>
            <Input
              type="number"
              value={recover}
              onChange={event => setRecover(event.target.value)}
              slotProps={{ input: { 'data-testid': 'status-edit-hysteresis-recover' } }}
            />
          </FormControl>
        </Stack>
      </Stack>
    </ActionDialog>
  );
}
