import { useRef, useState, type ReactNode } from 'react';
import Box from '@mui/joy/Box';
import Button from '@mui/joy/Button';
import Checkbox from '@mui/joy/Checkbox';
import Chip from '@mui/joy/Chip';
import ChipDelete from '@mui/joy/ChipDelete';
import List from '@mui/joy/List';
import ListDivider from '@mui/joy/ListDivider';
import ListItem from '@mui/joy/ListItem';
import ListItemDecorator from '@mui/joy/ListItemDecorator';
import ListSubheader from '@mui/joy/ListSubheader';
import Menu from '@mui/joy/Menu';
import MenuItem from '@mui/joy/MenuItem';
import Stack from '@mui/joy/Stack';
import type { ChatArtifactCounts, ChatArtifactFacets } from '@shared/chat';
import { ARTIFACT_FILTER_TYPES, ARTIFACT_ORIGINS, typeLabel } from '../artifactLibrary';
import { FilterIcon } from '../icons';
import { ACCESS_FILTERS, ACCESS_META } from './artifactLive';
import { activeFilterCount, DEFAULT_ARTIFACTS_FILTER, toggle, type ArtifactsFilter } from './artifactsFilter';
import { useMenuDismiss } from './useMenuDismiss';

const ORIGIN_OPTIONS = ARTIFACT_ORIGINS.filter(
  (entry): entry is { value: 'desktop' | 'web'; label: string } => entry.value !== 'all'
);

type Pill = { key: string; label: string; testId: string; remove: () => ArtifactsFilter };

function pillsOf(filter: ArtifactsFilter): Pill[] {
  return [
    ...filter.access.map(level => ({
      key: `access-${level}`,
      label: ACCESS_META[level].label,
      testId: `artifacts-place-filter-pill-access-${level}`,
      remove: () => ({ ...filter, access: filter.access.filter(entry => entry !== level) }),
    })),
    ...filter.types.map(type => ({
      key: `type-${type}`,
      label: typeLabel(type),
      testId: `artifacts-place-filter-pill-type-${type}`,
      remove: () => ({ ...filter, types: filter.types.filter(entry => entry !== type) }),
    })),
    ...filter.origins.map(origin => ({
      key: `origin-${origin}`,
      label: ORIGIN_OPTIONS.find(entry => entry.value === origin)?.label ?? origin,
      testId: `artifacts-place-filter-pill-origin-${origin}`,
      remove: () => ({ ...filter, origins: filter.origins.filter(entry => entry !== origin) }),
    })),
  ];
}

function Group({ label, children }: { label: string; children: ReactNode }) {
  return (
    <ListItem nested>
      <ListSubheader sx={{ fontSize: 10, letterSpacing: '0.08em', textTransform: 'uppercase' }}>{label}</ListSubheader>
      <List aria-label={label} size="sm">
        {children}
      </List>
    </ListItem>
  );
}

function Option({
  label,
  icon,
  count,
  checked,
  onToggle,
  testId,
}: {
  label: string;
  icon?: ReactNode;
  count: number | undefined;
  checked: boolean;
  onToggle: () => void;
  testId: string;
}) {
  return (
    <MenuItem role="menuitemcheckbox" aria-checked={checked} onClick={onToggle} data-testid={testId}>
      <ListItemDecorator>
        {/* Visual only: the menu item is the control, so the box is neither focused nor announced. */}
        <Checkbox
          size="sm"
          checked={checked}
          readOnly
          tabIndex={-1}
          aria-hidden="true"
          slotProps={{ input: { tabIndex: -1, 'aria-hidden': true } }}
          sx={{ pointerEvents: 'none' }}
        />
      </ListItemDecorator>
      {icon && <Box sx={{ display: 'inline-flex', color: 'text.tertiary', mr: 0.75 }}>{icon}</Box>}
      <Box component="span" sx={{ flex: 1 }}>
        {label}
      </Box>
      {count !== undefined && (
        <Box component="span" sx={{ pl: 2, color: 'text.tertiary', fontSize: 'xs' }} data-testid={`${testId}-count`}>
          {count}
        </Box>
      )}
    </MenuItem>
  );
}

/**
 * Access, Type and Origin behind one `Filter` button: a popover of checkbox groups with counts,
 * with every active value as a removable pill beside the button and `Clear` once two or more are
 * active. Access counts are the list's own facets (they follow the search); Type and Origin counts
 * are one-row reads (see ArtifactLibrary.counts), since the server has no group-by. A count that
 * has not arrived is left off rather than shown as zero. Access shows only while something is
 * live, or while an access is picked.
 */
export function FilterPopover({
  filter,
  counts,
  facets,
  onChange,
}: {
  filter: ArtifactsFilter;
  counts: ChatArtifactCounts | null;
  facets: ChatArtifactFacets | null;
  onChange: (filter: ArtifactsFilter) => void;
}) {
  const [open, setOpen] = useState(false);
  const anchor = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  useMenuDismiss(open, () => setOpen(false), anchor, menu);
  const active = activeFilterCount(filter);
  const pills = pillsOf(filter);
  const showAccess = facets === null || facets.live > 0 || filter.access.length > 0;
  const clear = () => onChange({ ...DEFAULT_ARTIFACTS_FILTER, status: filter.status });

  return (
    <Stack
      direction="row"
      alignItems="center"
      sx={{ flexWrap: 'wrap', columnGap: 0.75, rowGap: 0.5, minWidth: 0 }}
      data-testid="artifacts-place-filters"
    >
      <Button
        ref={anchor}
        size="sm"
        variant={active > 0 ? 'soft' : 'outlined'}
        color={active > 0 ? 'primary' : 'neutral'}
        startDecorator={<FilterIcon />}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen(current => !current)}
        data-testid="artifacts-place-filter-btn"
      >
        {active > 0 ? `Filter \u00b7 ${active}` : 'Filter'}
      </Button>
      <Menu
        open={open}
        anchorEl={anchor.current}
        ref={menu}
        placement="bottom-start"
        size="sm"
        data-testid="artifacts-place-filter-popover"
        sx={{ minWidth: 220, maxHeight: 'min(80vh, 640px)', overflowY: 'auto', zIndex: 1300 }}
      >
        {showAccess && (
          <Group label="Access">
            {ACCESS_FILTERS.map(level => (
              <Option
                key={level}
                label={ACCESS_META[level].label}
                icon={ACCESS_META[level].icon}
                count={facets?.byAccess[level]}
                checked={filter.access.includes(level)}
                // An access level only exists on a live page, so picking one also picks Live.
                onToggle={() => {
                  const access = toggle(filter.access, level);
                  onChange({ ...filter, access, status: access.length > 0 ? 'live' : filter.status });
                }}
                testId={`artifacts-place-access-${level}-btn`}
              />
            ))}
          </Group>
        )}
        <Group label="Type">
          {ARTIFACT_FILTER_TYPES.map(type => (
            <Option
              key={type}
              label={typeLabel(type)}
              count={counts?.types?.[type]}
              checked={filter.types.includes(type)}
              onToggle={() => onChange({ ...filter, types: toggle(filter.types, type) })}
              testId={`artifacts-place-type-${type}-btn`}
            />
          ))}
        </Group>
        <Group label="Origin">
          {ORIGIN_OPTIONS.map(entry => (
            <Option
              key={entry.value}
              label={entry.label}
              count={counts ? counts[entry.value] : undefined}
              checked={filter.origins.includes(entry.value)}
              onToggle={() => onChange({ ...filter, origins: toggle(filter.origins, entry.value) })}
              testId={`artifacts-place-origin-${entry.value}-btn`}
            />
          ))}
        </Group>
        {active > 0 && <ListDivider />}
        {active > 0 && (
          <MenuItem onClick={clear} data-testid="artifacts-place-filter-popover-clear-btn">
            Clear filters
          </MenuItem>
        )}
      </Menu>
      {pills.map(pill => (
        <Chip
          key={pill.key}
          size="sm"
          variant="soft"
          color="primary"
          endDecorator={
            <ChipDelete
              aria-label={`Remove ${pill.label} filter`}
              onDelete={() => onChange(pill.remove())}
              data-testid={`${pill.testId}-remove-btn`}
            />
          }
          data-testid={pill.testId}
        >
          {pill.label}
        </Chip>
      ))}
      {pills.length >= 2 && (
        <Button
          size="sm"
          variant="plain"
          color="neutral"
          onClick={clear}
          data-testid="artifacts-place-filter-clear-btn"
        >
          Clear
        </Button>
      )}
    </Stack>
  );
}
