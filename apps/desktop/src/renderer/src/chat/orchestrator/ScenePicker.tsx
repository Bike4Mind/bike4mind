import Box from '@mui/joy/Box';
import Button from '@mui/joy/Button';
import Typography from '@mui/joy/Typography';
import { useId } from 'react';
import { ORCHESTRATOR_VIEW_INFO } from './ViewSwitcher';

const SCENES = ['tavern', 'aquarium', 'office'] as const;

export type PickableScene = (typeof SCENES)[number];

export function ScenePicker({ onPick }: { onPick(scene: PickableScene): void }) {
  const labelId = useId();

  return (
    <Box
      role="group"
      aria-labelledby={labelId}
      data-testid="orchestrate-scene-picker"
      sx={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 1, pb: 1 }}
    >
      <Typography id={labelId} level="body-sm" textColor="text.secondary">
        View this chat in a scene
      </Typography>
      <Box sx={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'center', gap: 1 }}>
        {SCENES.map(view => {
          const { label, scene } = ORCHESTRATOR_VIEW_INFO[view];
          return (
            <Button
              key={view}
              type="button"
              size="sm"
              variant="outlined"
              color="neutral"
              onClick={() => onPick(view)}
              data-testid={`orchestrate-scene-picker-${view}`}
              sx={{ flexDirection: 'column', minWidth: 0, width: 112, p: 0.5, pb: 0.75, gap: 0.5 }}
            >
              <Box
                component="img"
                src={scene?.definition.map.backdrop}
                alt=""
                sx={{ width: '100%', height: 44, objectFit: 'cover', borderRadius: 'xs' }}
              />
              {label}
            </Button>
          );
        })}
      </Box>
    </Box>
  );
}
