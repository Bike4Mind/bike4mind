import React, { useEffect, useId, useRef, useState } from 'react';
import { Box, Button, Checkbox, Chip, ChipDelete, Sheet, Typography } from '@mui/joy';
import FilterListIcon from '@mui/icons-material/FilterList';

export type FilterOption = { value: string; label: string; count?: number };

export type FilterGroup = {
  id: string;
  label: string;
  options: FilterOption[];
  selected: readonly string[];
  onToggle: (value: string) => void;
};

export type ArtifactFilterPopoverProps = {
  groups: FilterGroup[];
  onClearAll: () => void;
};

const activeCountOf = (groups: FilterGroup[]) => groups.reduce((sum, group) => sum + group.selected.length, 0);

/**
 * The `Filter` button and its popover of checkbox groups with counts, plus a removable pill per
 * active filter and `Clear` once two or more are active. The button reads `Filter \u00b7 N`.
 */
export function ArtifactFilterPopover({ groups, onClearAll }: ArtifactFilterPopoverProps) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const popoverId = useId();
  const activeCount = activeCountOf(groups);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: MouseEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      setOpen(false);
      buttonRef.current?.focus();
    };
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [open]);

  const pills = groups.flatMap(group =>
    group.selected.map(value => ({
      key: `${group.id}-${value}`,
      label: group.options.find(option => option.value === value)?.label ?? value,
      remove: () => group.onToggle(value),
    }))
  );

  return (
    <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.75, flexWrap: 'wrap', minWidth: 0 }}>
      <Box ref={rootRef} sx={{ position: 'relative', flex: 'none' }}>
        <Button
          ref={buttonRef}
          size="sm"
          variant="outlined"
          color="neutral"
          startDecorator={<FilterListIcon />}
          aria-expanded={open}
          aria-controls={open ? popoverId : undefined}
          aria-haspopup="dialog"
          onClick={() => setOpen(current => !current)}
          data-testid="artifact-library-filter-btn"
          sx={{ minHeight: 34 }}
        >
          {activeCount > 0 ? `Filter \u00b7 ${activeCount}` : 'Filter'}
        </Button>
        {open && (
          <Sheet
            id={popoverId}
            role="dialog"
            aria-label="Filters"
            variant="outlined"
            data-testid="artifact-library-filter-popover"
            sx={{
              position: 'absolute',
              top: 'calc(100% + 6px)',
              left: 0,
              zIndex: 'popup',
              width: 260,
              maxHeight: '70vh',
              overflowY: 'auto',
              borderRadius: 'md',
              boxShadow: 'lg',
              py: 0.75,
            }}
          >
            {groups.map(group => (
              <Box key={group.id} role="group" aria-label={group.label} sx={{ px: 1, pb: 0.5 }}>
                <Typography
                  level="body-xs"
                  textColor="text.tertiary"
                  sx={{ px: 0.5, pt: 0.75, pb: 0.5, textTransform: 'uppercase', letterSpacing: '0.05em' }}
                >
                  {group.label}
                </Typography>
                {group.options.map(option => (
                  <Box
                    key={option.value}
                    sx={{
                      display: 'flex',
                      alignItems: 'center',
                      gap: 1,
                      px: 0.5,
                      py: 0.5,
                      borderRadius: 'sm',
                      '&:hover': { bgcolor: 'background.level1' },
                    }}
                  >
                    <Checkbox
                      size="sm"
                      label={option.label}
                      checked={group.selected.includes(option.value)}
                      onChange={() => group.onToggle(option.value)}
                      slotProps={{
                        input: { 'data-testid': `artifact-filter-${group.id}-${option.value}` },
                      }}
                      sx={{ flex: 1, minWidth: 0 }}
                    />
                    {option.count !== undefined && (
                      <Typography level="body-xs" textColor="text.tertiary">
                        {option.count.toLocaleString()}
                      </Typography>
                    )}
                  </Box>
                ))}
              </Box>
            ))}
            {activeCount > 0 && (
              <Box sx={{ borderTop: '1px solid', borderColor: 'divider', mt: 0.5, pt: 0.75, px: 1 }}>
                <Button
                  size="sm"
                  variant="plain"
                  color="neutral"
                  onClick={onClearAll}
                  data-testid="artifact-library-filter-popover-clear-btn"
                >
                  Clear filters
                </Button>
              </Box>
            )}
          </Sheet>
        )}
      </Box>
      {pills.map(pill => (
        <Chip
          key={pill.key}
          size="sm"
          variant="outlined"
          color="primary"
          data-testid={`artifact-filter-pill-${pill.key}`}
          endDecorator={<ChipDelete aria-label={`Remove ${pill.label} filter`} onDelete={pill.remove} />}
        >
          {pill.label}
        </Chip>
      ))}
      {pills.length >= 2 && (
        <Button
          size="sm"
          variant="plain"
          color="neutral"
          onClick={onClearAll}
          data-testid="artifact-library-filter-clear-btn"
        >
          Clear
        </Button>
      )}
    </Box>
  );
}

export default ArtifactFilterPopover;
