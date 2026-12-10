import { useState, type ReactNode } from 'react';
import { Input, Stack } from '@mui/joy';
import {
  STUDIO_COMPOSITION_LIMITS,
  type StudioCompositionBrief,
  type StudioCompositionResponse,
  type StudioCompositionTemplate,
} from '@bike4mind/common';
import { StudioPanel, StudioSectionLabel } from '../design/StudioPanel';
import ProductPhotoField from './ProductPhotoField';
import { useFieldAutosave, useReportDirty } from './useFieldAutosave';

/** The dirty key of a product photo upload in flight; the editor holds Direct while it is set. */
export const PRODUCT_PHOTO_UPLOAD_KEY = 'brief-product-photo';

type BriefTextField = 'summary' | 'audience' | 'callToAction' | 'tone';

type TextFieldSpec = { field: BriefTextField; label: string; placeholder: string; maxLength: number };

/** The brief fields a template asks for; the product photo is an ad's. */
type BriefLayout = { textFields: TextFieldSpec[]; productPhoto: boolean };

const AD_TEXT_FIELDS: TextFieldSpec[] = [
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
];

const AD_LAYOUT: BriefLayout = { textFields: AD_TEXT_FIELDS, productPhoto: true };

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
const withField = <Key extends keyof StudioCompositionBrief>(
  brief: StudioCompositionBrief,
  key: Key,
  value: StudioCompositionBrief[Key] | ''
): StudioCompositionBrief => {
  const { [key]: _previous, ...rest } = brief;
  return value ? { ...rest, [key]: value } : rest;
};

/**
 * The production's brief, shaped by its template: for an ad the one-line idea, who it is for, the call to action
 * and the product photo; for a short film its premise and tone.
 */
const BriefPanel = ({
  composition,
  length,
}: {
  composition: StudioCompositionResponse;
  /** The timeline's Length field, placed after the text fields. */
  length?: ReactNode;
}) => {
  const { value: brief, set } = useFieldAutosave(composition.id, 'brief', composition.brief);
  const layout = BRIEF_LAYOUTS[composition.template] ?? AD_LAYOUT;
  // An upload in flight counts as unsaved, so Direct waits and closing the tab asks first.
  const [photoUploading, setPhotoUploading] = useState(false);
  useReportDirty(PRODUCT_PHOTO_UPLOAD_KEY, photoUploading);

  return (
    <StudioPanel testId="production-brief-panel" aria-label="Brief">
      <StudioSectionLabel>Brief</StudioSectionLabel>
      {layout.textFields.map(({ field, label, placeholder, maxLength }) => (
        <Stack key={field} spacing={0.5}>
          <StudioSectionLabel htmlFor={`production-brief-${field}`}>{label}</StudioSectionLabel>
          <Input
            size="sm"
            id={`production-brief-${field}`}
            placeholder={placeholder}
            value={brief[field] ?? ''}
            onChange={event => set(current => withField(current, field, event.target.value))}
            slotProps={{ input: { maxLength, 'data-testid': `production-brief-${field}-input` } }}
          />
        </Stack>
      ))}
      {length && <Stack sx={{ maxWidth: 160 }}>{length}</Stack>}
      {layout.productPhoto && (
        <Stack spacing={0.5}>
          <StudioSectionLabel>Product photo</StudioSectionLabel>
          <ProductPhotoField
            fileId={brief.productFileId ?? null}
            pickLabels={{ empty: 'Choose from Library', set: 'Replace' }}
            onChange={photo => set(current => withField(current, 'productFileId', photo?.id ?? ''))}
            onBusyChange={setPhotoUploading}
            testIdPrefix="production-brief-product-photo"
          />
        </Stack>
      )}
    </StudioPanel>
  );
};

export default BriefPanel;
