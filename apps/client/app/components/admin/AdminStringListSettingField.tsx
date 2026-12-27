import { useUpdateSettings } from '@client/app/hooks/data/settings';
import { getErrorMessage } from '@client/app/utils/error';
import type { AbuseControlGroup, SettingKey } from '@bike4mind/common';
import type { ReactNode } from 'react';
import { FormControl, FormHelperText, FormLabel, Grid, Textarea } from '@mui/joy';
import { useRequiredSettingsDraft } from './SettingsDraftProvider';
import { AbuseControlBadge } from './shared/AbuseControlBadge';
import { SettingFieldRow } from './shared/SettingFieldRow';

/** Parses the stored value, which arrives as an array or as its JSON string, into its string entries. */
export function toStringList(stored: unknown): string[] {
  let value = stored;
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value);
    } catch {
      return [];
    }
  }
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [];
}

const fromText = (text: string) =>
  text
    .split(/[\n,]/)
    .map(entry => entry.trim())
    .filter(Boolean);

/** The unsaved list, for content rendered under the input that reads or edits it. */
export type StringListDraft = { entries: string[]; setEntries: (entries: string[]) => void; disabled: boolean };

/**
 * Editor for a string-list object setting: one entry per line. The generic AdminSettingInputField
 * renders no input for object settings. The server validates and normalizes the list, so a refused
 * save shows its message here. Saves through the page SaveBar, so it renders inside a SettingsDraftProvider.
 */
const AdminStringListSettingField = ({
  setting,
  storedValue,
  hideAbuseBadge,
  disabled = false,
  renderBelowInput,
}: {
  setting: { key: SettingKey; name: string; description: string; abuseControl?: AbuseControlGroup };
  storedValue: unknown;
  index: number;
  /** For a page that already groups settings by abuse control, where the badge would repeat the heading. */
  hideAbuseBadge?: boolean;
  disabled?: boolean;
  renderBelowInput?: (draft: StringListDraft) => ReactNode;
}) => {
  const stored = toStringList(storedValue);
  const updateSettings = useUpdateSettings();
  const draft = useRequiredSettingsDraft('AdminStringListSettingField', setting.key, stored.join('\n'), {
    name: setting.name,
    equals: (left, right) => JSON.stringify(fromText(left)) === JSON.stringify(fromText(right)),
    save: text => updateSettings.mutateAsync({ key: setting.key, value: fromText(text) }),
  });
  const { value: text, setValue: setText } = draft;
  const inputDisabled = disabled || updateSettings.isPending || draft.pending;
  const saveError = updateSettings.error ? getErrorMessage(updateSettings.error) : undefined;

  return (
    <SettingFieldRow data-testid={`admin-setting-${setting.key}-row`}>
      <Grid tabIndex={0} aria-label={`${setting.name} settings editor`} container spacing={2}>
        <Grid xs={12} md={6}>
          <FormControl error={Boolean(saveError)} disabled={inputDisabled} sx={{ width: '100%' }}>
            <FormLabel>
              {setting.name}
              <AbuseControlBadge settingKey={setting.key} abuseControl={setting.abuseControl} hidden={hideAbuseBadge} />
            </FormLabel>
            <Textarea
              minRows={2}
              slotProps={{ textarea: { 'data-testid': `admin-setting-${setting.key}-input` } }}
              value={text}
              onChange={e => setText(e.target.value)}
            />
            <FormHelperText data-testid={`admin-setting-${setting.key}-helper`}>
              {saveError ?? setting.description}
            </FormHelperText>
          </FormControl>
          {renderBelowInput?.({
            entries: fromText(text),
            setEntries: entries => setText(entries.join('\n')),
            disabled: inputDisabled,
          })}
        </Grid>
      </Grid>
    </SettingFieldRow>
  );
};

export default AdminStringListSettingField;
