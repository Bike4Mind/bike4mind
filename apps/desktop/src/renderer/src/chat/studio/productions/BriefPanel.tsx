import Button from '@mui/joy/Button';
import Input from '@mui/joy/Input';
import Stack from '@mui/joy/Stack';
import Textarea from '@mui/joy/Textarea';
import {
  STUDIO_COMPOSITION_LIMITS,
  type StudioCompositionBrief,
  type StudioCompositionTemplate,
} from '@bike4mind/common';
import type { ProductionDetail, ProductionsApi } from '@shared/productions';
import { FieldLabel, PlanningSection, useReportStatus } from './FieldSaveStatus';
import { LibraryThumb } from './LibraryThumb';
import { useLibraryPicker } from './LibraryPicker';
import { useFieldAutosave, type FieldSaveStatus } from './useFieldAutosave';

type BriefTextField = 'summary' | 'audience' | 'callToAction' | 'tone';

type TextFieldSpec = { field: BriefTextField; label: string; placeholder: string; maxLength: number };

/** The brief fields a template asks for; the product photo is an ad's. Same as web Studio's BriefPanel. */
type BriefLayout = { textFields: TextFieldSpec[]; productPhoto: boolean };

const AD_LAYOUT: BriefLayout = {
  textFields: [
    {
      field: 'summary',
      label: 'The idea',
      placeholder: 'Our cold brew keeps you cool all summer',
      maxLength: STUDIO_COMPOSITION_LIMITS.briefSummaryMaxLength,
    },
    {
      field: 'audience',
      label: 'Audience',
      placeholder: 'Busy commuters, 25-40',
      maxLength: STUDIO_COMPOSITION_LIMITS.briefFieldMaxLength,
    },
    {
      field: 'callToAction',
      label: 'Call to action',
      placeholder: 'Try it free this week',
      maxLength: STUDIO_COMPOSITION_LIMITS.briefFieldMaxLength,
    },
  ],
  productPhoto: true,
};

const BRIEF_LAYOUTS: Partial<Record<StudioCompositionTemplate, BriefLayout>> = {
  short_film: {
    textFields: [
      {
        field: 'summary',
        label: 'Premise',
        placeholder: 'A lighthouse keeper finds a message in a bottle addressed to her',
        maxLength: STUDIO_COMPOSITION_LIMITS.briefSummaryMaxLength,
      },
      {
        field: 'tone',
        label: 'Tone',
        placeholder: 'Wistful, quiet, hopeful',
        maxLength: STUDIO_COMPOSITION_LIMITS.briefFieldMaxLength,
      },
    ],
    productPhoto: false,
  },
};

/** Sets a brief field, dropping it when cleared so an empty field is never stored as "". */
export const withField = <Key extends keyof StudioCompositionBrief>(
  brief: StudioCompositionBrief,
  key: Key,
  value: StudioCompositionBrief[Key] | ''
): StudioCompositionBrief => {
  const { [key]: _previous, ...rest } = brief;
  return value ? { ...rest, [key]: value } : rest;
};

export function BriefPanel({
  api,
  detail,
  onSaved,
  paused = false,
  onStatusChange,
}: {
  api: Pick<ProductionsApi, 'updateBrief' | 'libraryImages' | 'image'>;
  detail: ProductionDetail;
  onSaved: (next: ProductionDetail) => void;
  paused?: boolean;
  onStatusChange?: (status: FieldSaveStatus) => void;
}) {
  const {
    value: brief,
    set,
    status,
  } = useFieldAutosave(
    detail.brief,
    async next => {
      const result = await api.updateBrief({ id: detail.id, brief: next });
      if (result.ok) onSaved(result.value);
      return result;
    },
    paused
  );
  useReportStatus(status, onStatusChange);
  const layout = BRIEF_LAYOUTS[detail.template] ?? AD_LAYOUT;
  const { pick, picker } = useLibraryPicker(api);

  const pickProductPhoto = () =>
    pick({
      title: 'Choose the product photo',
      multiple: false,
      onPicked: ([image]) => image && set(current => withField(current, 'productFileId', image.id)),
    });

  return (
    <PlanningSection label="Brief" testId="production-brief-panel">
      {layout.textFields.map(({ field, label, placeholder, maxLength }) => {
        const common = {
          size: 'sm' as const,
          placeholder,
          value: brief[field] ?? '',
          onChange: (event: { target: { value: string } }) =>
            set(current => withField(current, field, event.target.value)),
        };
        return (
          <Stack key={field} spacing={0.5}>
            <FieldLabel htmlFor={`production-brief-${field}`}>{label}</FieldLabel>
            {field === 'summary' ? (
              <Textarea
                {...common}
                minRows={2}
                maxRows={6}
                slotProps={{
                  textarea: {
                    id: `production-brief-${field}`,
                    maxLength,
                    'data-testid': `production-brief-${field}-input`,
                  },
                }}
              />
            ) : (
              <Input
                {...common}
                slotProps={{
                  input: {
                    id: `production-brief-${field}`,
                    maxLength,
                    'data-testid': `production-brief-${field}-input`,
                  },
                }}
              />
            )}
          </Stack>
        );
      })}
      {layout.productPhoto && (
        <Stack spacing={0.5}>
          <FieldLabel>Product photo</FieldLabel>
          <Stack direction="row" spacing={1.5} alignItems="center">
            {brief.productFileId && (
              <LibraryThumb
                api={api}
                fileId={brief.productFileId}
                label="Product photo"
                size={56}
                onRemove={() => set(current => withField(current, 'productFileId', ''))}
                testId="production-brief-product-photo"
              />
            )}
            <Button
              size="sm"
              variant="outlined"
              color="neutral"
              onClick={pickProductPhoto}
              data-testid="production-brief-product-photo-btn"
            >
              {brief.productFileId ? 'Replace' : 'Choose from Library'}
            </Button>
          </Stack>
        </Stack>
      )}
      {picker}
    </PlanningSection>
  );
}
