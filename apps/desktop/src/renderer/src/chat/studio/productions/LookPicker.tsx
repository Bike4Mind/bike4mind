import { useState } from 'react';
import Box from '@mui/joy/Box';
import Button from '@mui/joy/Button';
import IconButton from '@mui/joy/IconButton';
import Stack from '@mui/joy/Stack';
import Typography from '@mui/joy/Typography';
import {
  PRODUCTION_TEMPLATE_IDS,
  PRODUCTION_TEMPLATE_INFO,
  type ProductionTemplateId,
} from '@shared/productionTemplates';
import { MinusIcon, PlayIcon } from '../../icons';
import { studioColor, studioFocusSx, studioRadius } from '../design/studioTokens';
import { TemplateSampleVideo } from './TemplateSample';
import { templateSample } from './templateSamples';

/** The looks that can be offered: one with no sample video has nothing to show for itself. */
export const offeredLooks = (): ProductionTemplateId[] =>
  PRODUCTION_TEMPLATE_IDS.filter(id => templateSample(id).video);

const pictureSx = { display: 'block', width: '100%', aspectRatio: '16 / 9', objectFit: 'cover' } as const;

/** "No template" or one of the offered looks, keeping the current one listed even without a sample. */
export function LookPicker({
  value,
  onChange,
  disabled,
  idPrefix,
}: {
  value: ProductionTemplateId | null;
  onChange: (id: ProductionTemplateId | null) => void;
  disabled: boolean;
  idPrefix: string;
}) {
  const [sample, setSample] = useState<ProductionTemplateId | null>(null);
  const offered = offeredLooks();
  const looks = PRODUCTION_TEMPLATE_IDS.filter(id => id === value || offered.includes(id));
  if (looks.length === 0) return null;
  return (
    <Stack spacing={0.75} role="group" aria-label="Template" data-testid={`${idPrefix}-looks`}>
      <Typography level="title-sm">Template</Typography>
      <Box
        sx={{
          display: 'grid',
          gridTemplateColumns: 'repeat(auto-fill, minmax(5rem, 1fr))',
          gridAutoRows: '1fr',
          gap: 1,
          maxWidth: '32rem',
        }}
      >
        {[null, ...looks].map(id => {
          const { poster, video } = id ? templateSample(id) : { poster: undefined, video: undefined };
          const name = id ? PRODUCTION_TEMPLATE_INFO[id].name : 'No template';
          return (
            <Box key={id ?? 'none'} sx={{ position: 'relative', display: 'flex' }}>
              <Box
                component="button"
                type="button"
                aria-pressed={id === value}
                disabled={disabled}
                onClick={() => onChange(id)}
                sx={{
                  ...studioFocusSx,
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 0.5,
                  width: '100%',
                  p: 0.5,
                  font: 'inherit',
                  color: studioColor('text'),
                  cursor: 'pointer',
                  bgcolor: 'transparent',
                  border: '2px solid',
                  borderColor: id === value ? studioColor('accent') : studioColor('hairline'),
                  borderRadius: studioRadius('sm'),
                  '&:disabled': { opacity: 0.45, cursor: 'default' },
                }}
                data-testid={`${idPrefix}-look-${id ?? 'none'}`}
              >
                {poster ? (
                  <Box component="img" src={poster} alt="" sx={pictureSx} />
                ) : (
                  <Box
                    aria-hidden
                    sx={{
                      ...pictureSx,
                      display: 'grid',
                      placeItems: 'center',
                      bgcolor: studioColor('sunken'),
                      color: studioColor('text-secondary'),
                    }}
                  >
                    <MinusIcon />
                  </Box>
                )}
                <Typography level="body-xs" component="span">
                  {name}
                </Typography>
              </Box>
              {id && video && (
                <IconButton
                  size="sm"
                  variant="soft"
                  color="neutral"
                  aria-label={`Play ${name} sample`}
                  onClick={() => setSample(id)}
                  sx={{
                    ...studioFocusSx,
                    '--IconButton-size': '1.5rem',
                    minWidth: '1.5rem',
                    minHeight: '1.5rem',
                    position: 'absolute',
                    top: '0.375rem',
                    right: '0.375rem',
                  }}
                  data-testid={`${idPrefix}-look-${id}-play-btn`}
                >
                  <PlayIcon />
                </IconButton>
              )}
            </Box>
          );
        })}
      </Box>
      {sample && (
        <Stack spacing={0.5}>
          <TemplateSampleVideo key={sample} templateId={sample} autoPlay />
          <Button
            size="sm"
            variant="plain"
            color="neutral"
            onClick={() => setSample(null)}
            sx={{ alignSelf: 'flex-end' }}
            data-testid={`${idPrefix}-look-sample-close-btn`}
          >
            Close sample
          </Button>
        </Stack>
      )}
    </Stack>
  );
}
