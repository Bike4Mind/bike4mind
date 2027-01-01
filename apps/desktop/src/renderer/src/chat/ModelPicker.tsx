import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import Box from '@mui/joy/Box';
import Button from '@mui/joy/Button';
import Chip from '@mui/joy/Chip';
import DialogActions from '@mui/joy/DialogActions';
import DialogContent from '@mui/joy/DialogContent';
import DialogTitle from '@mui/joy/DialogTitle';
import Dropdown from '@mui/joy/Dropdown';
import Input from '@mui/joy/Input';
import Menu from '@mui/joy/Menu';
import MenuButton from '@mui/joy/MenuButton';
import MenuItem from '@mui/joy/MenuItem';
import Modal from '@mui/joy/Modal';
import ModalDialog from '@mui/joy/ModalDialog';
import Stack from '@mui/joy/Stack';
import Typography from '@mui/joy/Typography';
import type { ChatModelOption, ChatSessionMeta } from '@shared/chat';
import { findModelOption, parseLocalModelId } from '@shared/chat';
import { serverIdOfRuntime } from '@shared/modelServers';
import {
  changeFilters as nextFilters,
  effectiveFilters,
  filterOptions,
  type FilterOptions,
  filtersActive,
  matchesFilters,
  matchesQuery,
  modelLocation,
  modelServer,
  NO_FILTERS,
  type ModelPickerFilters,
  type ServerRef,
  useModelPickerFilters,
  holdsLocalHistory,
  visibleControls,
} from './modelPickerFilters';
import {
  type LeaveDeviceCopy,
  type ModelGroup,
  type ModelSource,
  MODEL_SOURCES,
  type RowMark,
  serverPhrase,
  useModelSourceGroups,
} from './modelSources';
import type { NoLocalModels } from './noLocalModels';
import { formatCredits } from './statusLine';
import type { ModelCatalogController } from './useChat';

interface LocationChip {
  key: string;
  label: string;
}

/** Above this the list is long enough that scanning it beats scrolling it. */
const FILTER_THRESHOLD = 8;

/** Keys the menu, not the filter box, should act on - navigation, and the way out. */
const MENU_KEYS = new Set(['ArrowDown', 'ArrowUp', 'Home', 'End', 'PageUp', 'PageDown', 'Tab', 'Escape']);

/**
 * The model's name as the composer chip shows it. Claude's family names (Opus, Sonnet, Haiku,
 * Fable) are unambiguous on their own, so the vendor word goes; every other name is kept whole,
 * because "2.5 Pro" without its "Gemini" would say nothing.
 */
export function compactModelName(name: string): string {
  return name.replace(/^Claude (?=(Opus|Sonnet|Haiku|Fable)\b)/, '');
}

function shortLabel(models: readonly ChatModelOption[], modelId: string): string {
  return compactModelName(findModelOption(models, modelId)?.name ?? modelId);
}

/**
 * Newest first, undated after, else incoming order. Hosted rows sharing a name sort together on the
 * newest date among them, since one route can lack it; local rows keep catalog order. Relies on only
 * route twins sharing a hosted name (alignRouteTwinNames in b4m-core/llm-adapters/src/routeTwinNames.ts).
 */
export function sortByRecency(models: readonly ChatModelOption[]): ChatModelOption[] {
  const firstOfName = new Map<string, number>();
  const dateOfName = new Map<string, string>();
  models.forEach((model, index) => {
    firstOfName.set(model.name, firstOfName.get(model.name) ?? index);
    const date = model.releaseDate;
    if (date && !modelServer(model) && date > (dateOfName.get(model.name) ?? '')) dateOfName.set(model.name, date);
  });
  const dateOf = (model: ChatModelOption) => (modelServer(model) ? model.releaseDate : dateOfName.get(model.name));
  return models
    .map((model, index) => ({ model, index }))
    .sort((a, b) => {
      const [da, db] = [dateOf(a.model), dateOf(b.model)];
      if (da !== db) {
        if (da && db) return da < db ? 1 : -1;
        return da ? -1 : 1;
      }
      return firstOfName.get(a.model.name)! - firstOfName.get(b.model.name)! || a.index - b.index;
    })
    .map(entry => entry.model);
}

/** A hosted row names its provider and a local row its server, even when filtered to it. */
function providerLabel(model: ChatModelOption): string | undefined {
  return modelServer(model)?.name ?? model.backend;
}

/**
 * Each row's visible secondary line, keyed by model id. Unavailable reasons replace provider/id
 * details so filtering and rendering agree even when a server goes down.
 */
export function rowDetails(models: readonly ChatModelOption[]): Map<string, string | undefined> {
  const rowKey = (model: ChatModelOption) => `${model.server?.id ?? ''}\n${model.name}\n${providerLabel(model) ?? ''}`;
  const counts = new Map<string, number>();
  for (const model of models) counts.set(rowKey(model), (counts.get(rowKey(model)) ?? 0) + 1);
  return new Map(
    models.map(model => {
      if (model.unavailable !== undefined) return [model.id, model.unavailable];
      const provider =
        [
          providerLabel(model),
          model.baseModel && `LoRA on ${model.baseModel}`,
          model.supportsTools === false && 'No tools',
        ]
          .filter(Boolean)
          .join(' - ') || undefined;
      if ((counts.get(rowKey(model)) ?? 0) < 2) return [model.id, provider];
      return [model.id, provider ? `${provider} - ${model.id}` : model.id];
    })
  );
}

/** The first selectable model row of the menu the filter box sits in - the one the query narrowed to. */
function topMatch(filterInput: HTMLElement): HTMLElement | null {
  return (
    filterInput
      .closest('[role="menu"]')
      ?.querySelector<HTMLElement>('[data-testid="model-picker-option"]:not([data-unavailable])') ?? null
  );
}

function SwitchCost({ credits }: { credits: number | null }) {
  if (credits === null) return null;
  return (
    <Typography
      level="body-xs"
      textColor="warning.plainColor"
      noWrap
      title={`About ${formatCredits(credits)} credits to re-read this chat`}
      aria-label={`About ${formatCredits(credits)} credits to re-read this chat`}
      sx={{ flexShrink: 0 }}
      data-testid="model-picker-switch-cost"
    >
      ~{formatCredits(credits)} cr
    </Typography>
  );
}

/** Where a local model id runs, from the catalog entry or, when that is missing, from the id itself. */
function whereModelRuns(modelId: string, current: ChatModelOption | undefined, servers: readonly ServerRef[]): string {
  const listed = current && modelServer(current);
  if (listed) return serverPhrase(listed);
  const runtimeId = parseLocalModelId(modelId)?.runtimeId;
  const serverId = runtimeId ? serverIdOfRuntime(runtimeId) : null;
  if (!serverId) return 'this computer';
  return servers.find(server => server.id === serverId)?.name ?? 'a saved model server';
}

/** Where a row's model runs, so a hosted pick never looks like a local one. */
function LocationMark({ mark, location, warn }: { mark: RowMark; location: string; warn: boolean }) {
  return (
    <Box
      component="span"
      role="img"
      aria-label={mark.label}
      title={mark.label}
      data-testid="model-picker-option-location"
      data-location={location}
      sx={{ display: 'flex', flexShrink: 0, color: warn ? 'warning.plainColor' : 'text.tertiary' }}
    >
      {mark.icon}
    </Box>
  );
}

function FilterChip({
  selected,
  label,
  onClick,
  testId,
}: {
  selected: boolean;
  label: string;
  onClick: () => void;
  testId: string;
}) {
  return (
    <Chip
      size="sm"
      variant={selected ? 'soft' : 'plain'}
      color={selected ? 'primary' : 'neutral'}
      onClick={onClick}
      slotProps={{ action: { 'data-testid': testId, 'aria-pressed': selected } }}
    >
      {label}
    </Chip>
  );
}

/** A location (built-in or a model source's), then a provider or a server. Rows with nothing to choose between are left out. */
function FilterControls({
  filters,
  options,
  locations,
  onChange,
}: {
  filters: ModelPickerFilters;
  options: FilterOptions;
  /** The location chips after All, in source order. */
  locations: readonly LocationChip[];
  onChange: (change: Partial<ModelPickerFilters>) => void;
}) {
  const shown = visibleControls(filters, options);
  if (!shown.location && !shown.providers && !shown.servers) return null;
  const row = { px: 1, pb: 0.5, gap: 0.25, flexWrap: 'wrap' } as const;
  return (
    <Box data-testid="model-picker-filters">
      {shown.location && (
        <Stack direction="row" role="group" aria-label="Location" sx={row}>
          {[{ key: 'all', label: 'All' }, ...locations].map(location => (
            <FilterChip
              key={location.key}
              selected={filters.location === location.key}
              label={location.label}
              onClick={() => onChange({ location: location.key })}
              testId={`model-picker-location-${location.key}`}
            />
          ))}
        </Stack>
      )}
      {shown.providers && (
        <Stack direction="row" role="group" aria-label="Provider" sx={row}>
          <FilterChip
            selected={!filters.provider}
            label="Any provider"
            onClick={() => onChange({ provider: null })}
            testId="model-picker-provider-any"
          />
          {options.providers.map(provider => (
            <FilterChip
              key={provider}
              selected={filters.provider === provider}
              label={provider}
              onClick={() => onChange({ provider })}
              testId={`model-picker-provider-${provider}`}
            />
          ))}
        </Stack>
      )}
      {shown.servers && (
        <Stack direction="row" role="group" aria-label="Server" sx={row}>
          <FilterChip
            selected={!filters.server}
            label="Any server"
            onClick={() => onChange({ server: null })}
            testId="model-picker-server-any"
          />
          {options.servers.map(server => (
            <FilterChip
              key={server.id}
              selected={filters.server === server.id}
              label={server.name}
              onClick={() => onChange({ server: server.id })}
              testId={`model-picker-server-${server.id}`}
            />
          ))}
        </Stack>
      )}
    </Box>
  );
}

/** Asked before a conversation that has stayed local moves off this device; the copy is the target group's. */
function LeaveDeviceDialog({
  where,
  to,
  copy,
  onConfirm,
  onCancel,
}: {
  /** Where the conversation runs now, as a phrase ("this computer", a server's name). */
  where: string;
  to: ChatModelOption;
  copy: LeaveDeviceCopy;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  return (
    <Modal open onClose={onCancel}>
      <ModalDialog size="sm" data-testid="model-picker-hosted-dialog">
        <DialogTitle>{copy.title}</DialogTitle>
        <DialogContent>{copy.body(where, to)}</DialogContent>
        <DialogActions>
          <Button color="warning" onClick={onConfirm} data-testid="model-picker-hosted-confirm-btn">
            Switch to {to.name}
          </Button>
          <Button variant="outlined" color="neutral" onClick={onCancel} data-testid="model-picker-hosted-cancel-btn">
            Stay local
          </Button>
        </DialogActions>
      </ModalDialog>
    </Modal>
  );
}

function StatusLine({ children, color, testId }: { children: ReactNode; color: string; testId?: string }) {
  return (
    <Typography level="body-xs" textColor={color} sx={{ px: 1.5, py: 0.5, whiteSpace: 'normal' }} data-testid={testId}>
      {children}
    </Typography>
  );
}

function GroupHeading({ group, warn }: { group: ModelGroup; warn: boolean }) {
  return (
    <Stack direction="row" alignItems="center" spacing={0.5} sx={{ px: 1.5, pt: 1, pb: 0.25, minWidth: 0 }}>
      <Typography
        level="body-xs"
        fontWeight="lg"
        textColor="text.tertiary"
        sx={{ minWidth: 0 }}
        data-testid="model-picker-group-label"
      >
        {group.label}
        {warn && group.warning && (
          <Typography component="span" fontWeight="md" textColor="warning.plainColor">
            {' '}
            - {group.warning}
          </Typography>
        )}
      </Typography>
      {group.headingSlot}
      {group.headingAside && (
        <>
          <Box sx={{ flex: 1 }} />
          <Box sx={{ flexShrink: 0, color: 'text.tertiary', typography: 'body-xs' }}>{group.headingAside}</Box>
        </>
      )}
    </Stack>
  );
}

interface ShownGroup {
  group: ModelGroup;
  rows: ChatModelOption[];
}

/** The location chips: every source's that always shows, plus any other with rows, each once. */
function locationChips(sources: readonly ModelSource[], present: readonly string[]): LocationChip[] {
  const chips = new Map<string, LocationChip>();
  for (const { filter } of sources) {
    if (!chips.has(filter.key) && (filter.always || present.includes(filter.key))) {
      chips.set(filter.key, { key: filter.key, label: filter.label });
    }
  }
  return [...chips.values()];
}

/**
 * Which model answers this conversation, changed without leaving it.
 *
 * Sits under the composer rather than in a settings route because the choice is part of asking
 * the question - the cost and capability of the next turn - and a user comparing two models on
 * one prompt should not have to navigate away between attempts.
 *
 * The rows come from model sources (modelSources.tsx): each contributes headed groups and decides
 * how picking one of its rows applies. This component owns only the menu, the filters and the
 * states that are about the conversation's saved model.
 */
export function ModelPicker({
  catalog,
  modelId,
  disabled,
  onSelect,
  noLocal,
  onOpenModels,
  local,
  switchCredits,
  servers,
  hasHistory = false,
  sessionId,
  session = null,
  sources = MODEL_SOURCES,
}: {
  catalog: ModelCatalogController;
  /** The conversation's saved model. May not be in `catalog.models` - see `unavailable`. */
  modelId: string | null;
  disabled?: boolean;
  /** How a row from a group with no `select` of its own applies. */
  onSelect: (model: string) => void;
  /** Signed out with no device model: the picker names that instead of the saved model. */
  noLocal?: NoLocalModels | null;
  onOpenModels?: () => void;
  /** Signed out: models are on this device, not on a server. */
  local?: boolean;
  /** Credits the first turn on another model spends re-reading this conversation, or null to say nothing. */
  switchCredits?: (model: ChatModelOption) => number | null;
  /** Saved model servers, offered as filters even when they list no chat model. */
  servers?: readonly ServerRef[];
  /** The conversation has messages, so moving it from a local model to a hosted one sends them. */
  hasHistory?: boolean;
  /** The conversation the picker is acting for; a pending hosted-switch question is dropped when it changes. */
  sessionId?: string | null;
  /** The conversation itself, for sources that read more than its model. */
  session?: ChatSessionMeta | null;
  /** Must be the same array for the life of the picker: each source's groups come from a hook. */
  sources?: readonly ModelSource[];
}) {
  const [filter, setFilter] = useState('');
  const [savedFilters, setFilters] = useModelPickerFilters();
  const [pendingSwitch, setPendingSwitch] = useState<{
    model: ChatModelOption;
    group: ModelGroup;
    key: string;
  } | null>(null);
  const { models } = catalog;

  /** False once the user has asked to leave the filter box - see `bindFilter`. */
  const holdFilter = useRef(true);

  /**
   * Holds focus in the filter box while a query is being typed.
   *
   * Joy's menu re-focuses its highlighted item every time the set of items changes, and it only
   * declines to when the focus it would steal is OUTSIDE the menu - which a filter box sitting
   * inside the menu never is. Every keystroke narrows the list, so without this the box loses
   * focus after one character and the rest of the query goes nowhere.
   *
   * It has to be an event listener rather than an effect keyed on the matches: the steal lands in
   * the render AFTER the one that narrowed the list, which an effect of ours does not see. Taking
   * focus back on `focusin` catches it whenever it happens. Navigation keys clear `holdFilter`
   * first, so arrowing into the list still works.
   */
  const bindFilter = useCallback((node: HTMLInputElement | null) => {
    const menu = node?.closest('[role="menu"]');
    if (!node || !menu) return;
    holdFilter.current = true;
    node.focus({ preventScroll: true });
    const restore = (event: Event) => {
      if (event.target === node) {
        holdFilter.current = true; // clicked back into the box after arrowing away
        return;
      }
      // `preventScroll` or the menu scrolls back to the top on every wheel tick: scrolling moves
      // rows under a stationary pointer, Joy focuses the row it thinks is hovered, and bringing
      // focus back here would scroll this box - the menu's first child - into view.
      if (holdFilter.current) node.focus({ preventScroll: true });
    };
    menu.addEventListener('focusin', restore);
    return () => menu.removeEventListener('focusin', restore);
  }, []);

  const groups = useModelSourceGroups(sources, {
    catalog,
    modelId,
    session,
    sessionId: sessionId ?? null,
    hasHistory,
    local: !!local,
    servers: servers ?? [],
  });

  // A group holding the conversation's pick in fields of its own wins over a match on the saved id.
  const claimed = groups.find(group => group.current !== undefined);
  const claimedRow = claimed && findModelOption(claimed.rows, claimed.current);
  const current = claimed ? claimedRow : findModelOption(models, modelId);
  const currentGroup = claimed ?? groups.find(group => !!current && group.rows.includes(current));
  // A saved model missing from a list that LOADED is genuinely gone from this deployment.
  // While the list is empty because it could not be read, nothing is known, so nothing is said.
  const missing = !claimed && !!modelId && models.length > 0 && !current;
  // Local mode: a hosted id or the placeholder is replaced by main as soon as it sees a list.
  const selecting = missing && local && !parseLocalModelId(modelId);
  const unavailable = missing && !selecting;
  const lockedPick = unavailable ? findModelOption(catalog.locked, modelId) : undefined;
  const serverDown = current?.pending ? undefined : current?.unavailable;

  const rows = useMemo(() => groups.flatMap(group => group.rows), [groups]);
  const locationOf = useMemo(() => {
    const byRow = new Map(groups.flatMap(group => group.rows.map(row => [row, group.location] as const)));
    return (model: ChatModelOption) => byRow.get(model) ?? modelLocation(model);
  }, [groups]);
  const details = useMemo(() => rowDetails(rows), [rows]);
  const options = useMemo(() => filterOptions(rows, servers, locationOf), [rows, servers, locationOf]);
  const filters = useMemo(() => effectiveFilters(savedFilters, options), [savedFilters, options]);
  const chips = useMemo(() => locationChips(sources, options.locations), [sources, options.locations]);
  const chipLabel = useMemo(() => new Map(chips.map(chip => [chip.key, chip.label])), [chips]);
  const query = filter.trim();
  const shown = useMemo((): ShownGroup[] => {
    const inLocation = (group: ModelGroup) => filters.location === 'all' || filters.location === group.location;
    return groups.flatMap(group => {
      const matched = sortByRecency(group.rows).filter(
        model =>
          matchesFilters(model, filters, group.location) &&
          matchesQuery(model, filter, details.get(model.id), chipLabel.get(group.location) ?? group.location)
      );
      // A group with no rows of its own (a status line, a sign-in footer) shows unless filtered away.
      const keep = matched.length > 0 || (group.rows.length === 0 && !query && inLocation(group));
      return keep ? [{ group, rows: matched }] : [];
    });
  }, [groups, filters, filter, query, details, chipLabel]);
  const matchCount = shown.reduce((sum, entry) => sum + entry.rows.length, 0);
  const headed = shown.length > 1;
  const emptyServer =
    filters.server && !models.some(model => modelServer(model)?.id === filters.server)
      ? options.servers.find(server => server.id === filters.server)?.name
      : undefined;
  const changeFilters = (change: Partial<ModelPickerFilters>) => setFilters(nextFilters(filters, change));
  const leavingLocal = holdsLocalHistory(modelId, hasHistory);

  // A question asked about one conversation's model must not be answered for another's.
  const pendingKey = `${sessionId ?? ''}\n${modelId ?? ''}`;
  const pending = pendingSwitch?.key === pendingKey ? pendingSwitch : null;
  useEffect(() => setPendingSwitch(null), [pendingKey]);

  const apply = (model: ChatModelOption, group: ModelGroup) => {
    if (group.select) void group.select(model);
    else onSelect(model.id);
  };

  const choose = (model: ChatModelOption, group: ModelGroup) => {
    if (group.leavesDevice && leavingLocal) setPendingSwitch({ model, group, key: pendingKey });
    else apply(model, group);
  };

  const label =
    noLocal && models.length === 0 && !claimed
      ? 'No local model'
      : selecting
        ? 'Selecting model...'
        : claimed
          ? compactModelName(claimedRow?.name ?? claimed.current ?? '')
          : modelId
            ? shortLabel(lockedPick ? [lockedPick] : models, modelId)
            : 'No conversation';
  const chip = currentGroup?.chip;
  const warnChip = unavailable || !!serverDown;

  return (
    <Dropdown onOpenChange={(_event, open) => open && setFilter('')}>
      <MenuButton
        size="sm"
        variant="plain"
        color={warnChip ? 'warning' : 'neutral'}
        disabled={disabled}
        aria-label={`Model: ${label}${chip ? chip.aria : ''}${warnChip ? ' (unavailable)' : ''}`}
        // The row's anchor: it never shrinks, so the name is never cut. Everything else in the
        // row gives way or wraps first.
        sx={{ fontWeight: 'normal', minWidth: 0, flexShrink: 0, borderRadius: 'xl' }}
        slotProps={{ root: { 'data-testid': 'model-picker-btn' } }}
      >
        <Typography level="body-xs" noWrap textColor="inherit">
          {label}
          {chip && (
            <Typography component="span" textColor="text.tertiary" data-testid="model-picker-btn-suffix">
              {` \u00b7 ${chip.suffix}`}
            </Typography>
          )}
          {warnChip ? ' (unavailable)' : ''}
        </Typography>
      </MenuButton>

      <Menu size="sm" placement="top-start" sx={{ maxHeight: 400, overflow: 'auto', minWidth: 320, maxWidth: 440 }}>
        {rows.length > FILTER_THRESHOLD && (
          <Box sx={{ px: 1, pb: 0.5 }}>
            <Input
              size="sm"
              value={filter}
              placeholder="Filter models..."
              onChange={event => setFilter(event.target.value)}
              onKeyDown={event => {
                // A typed query has one obvious answer, so Enter takes it rather than making the
                // user arrow down into a list they just narrowed to the thing they wanted. It
                // clicks the row rather than calling `onSelect` here, because only the row's own
                // click also closes the menu: Joy's Dropdown re-asserts its internal open state
                // over an `open` prop driven from outside. And the click has to leave this
                // handler first - dispatched from inside the keydown, the close never lands.
                if (event.key === 'Enter' && query && matchCount > 0) {
                  event.stopPropagation();
                  const row = topMatch(event.currentTarget);
                  queueMicrotask(() => row?.click());
                  return;
                }
                if (MENU_KEYS.has(event.key)) {
                  holdFilter.current = false;
                  return;
                }
                // Typing must reach the box: Joy's menu treats printable keys as type-ahead and
                // moves the highlight instead, which eats every character after the first.
                event.stopPropagation();
              }}
              slotProps={{ input: { ref: bindFilter, 'data-testid': 'model-picker-filter' } }}
            />
          </Box>
        )}

        {rows.length > 0 && (
          <FilterControls filters={filters} options={options} locations={chips} onChange={changeFilters} />
        )}

        {unavailable && (
          <StatusLine color="warning.plainColor" testId="model-picker-unavailable">
            This conversation is set to {lockedPick?.name ?? modelId}, which{' '}
            {lockedPick
              ? 'free accounts can only use in web chat'
              : local
                ? 'is not installed on this device'
                : 'this server does not offer'}
            . Pick another; otherwise the next message switches automatically.
          </StatusLine>
        )}

        {noLocal && (
          // A menu item rather than loose text so keyboard and screen-reader users reach it; it rechecks on activation.
          <MenuItem
            onClick={() => void catalog.reload()}
            sx={{ whiteSpace: 'normal', alignItems: 'flex-start' }}
            data-testid="model-picker-no-local"
          >
            <Typography level="body-xs" textColor="text.tertiary">
              {noLocal.reason}
            </Typography>
          </MenuItem>
        )}

        {noLocal?.fix === 'open-models' && onOpenModels && (
          <MenuItem onClick={onOpenModels} data-testid="model-picker-open-models-item">
            Open Models
          </MenuItem>
        )}

        {serverDown && current && models.includes(current) && (
          <StatusLine color="warning.plainColor" testId="model-picker-server-down">
            This conversation is set to {modelId}, but {serverDown}. Pick another model, or check the server under
            Settings, Model servers.
          </StatusLine>
        )}

        {shown.map(({ group, rows: groupRows }) => (
          <Box
            key={group.key}
            role="group"
            aria-label={group.label || undefined}
            data-testid="model-picker-group"
            data-group={group.key}
          >
            {group.label && (headed || group.headingSlot || group.headingAside) && (
              <GroupHeading group={group} warn={leavingLocal} />
            )}
            {group.belowHeading}
            {group.loading && group.rows.length === 0 && (
              <StatusLine color="text.tertiary">Loading models...</StatusLine>
            )}
            {!noLocal && !group.loading && group.error && (
              <StatusLine color="danger.plainColor">{group.error}</StatusLine>
            )}
            {!noLocal && !group.loading && !group.error && group.rows.length === 0 && group.empty && (
              <StatusLine color="text.tertiary" testId="model-picker-empty">
                {group.empty}
              </StatusLine>
            )}
            {groupRows.map(model => {
              const selected = model === current;
              const detail = details.get(model.id);
              return (
                <MenuItem
                  key={model.id}
                  selected={selected}
                  disabled={!!model.unavailable}
                  onClick={() => choose(model, group)}
                  data-testid="model-picker-option"
                  data-unavailable={model.unavailable ? 'true' : undefined}
                  sx={{ minBlockSize: 0, py: 0.25, gap: 1 }}
                >
                  <LocationMark
                    mark={group.mark(model)}
                    location={group.location}
                    warn={leavingLocal && !!group.warning}
                  />
                  <Typography level="body-sm" noWrap sx={{ flex: '1 1 auto', minWidth: 0 }}>
                    {selected ? '\u2022 ' : ''}
                    {model.name}
                  </Typography>
                  {detail && (
                    <Typography
                      level="body-xs"
                      textColor={model.unavailable ? 'warning.plainColor' : 'text.tertiary'}
                      noWrap
                      title={detail}
                      sx={{ flex: '0 1 auto', minWidth: 0, maxWidth: '55%' }}
                      data-testid="model-picker-option-detail"
                    >
                      {detail}
                    </Typography>
                  )}
                  {!model.unavailable && !selected && switchCredits && <SwitchCost credits={switchCredits(model)} />}
                </MenuItem>
              );
            })}
            {group.footer}
          </Box>
        ))}

        {rows.length > 0 && matchCount === 0 && (
          <Stack direction="row" alignItems="center" spacing={1} sx={{ px: 1.5, py: 0.5 }}>
            <Typography
              level="body-xs"
              textColor="text.tertiary"
              sx={{ whiteSpace: 'normal' }}
              data-testid="model-picker-no-match"
            >
              {emptyServer && !query
                ? `${emptyServer} lists no chat models.`
                : query
                  ? `Nothing matches "${filter}"${filtersActive(filters) ? ' with these filters' : ''}.`
                  : 'No models match these filters.'}
            </Typography>
            {filtersActive(filters) && (
              // A button, not a MenuItem: activating a MenuItem closes the menu.
              <Button
                size="sm"
                variant="plain"
                onClick={() => setFilters(NO_FILTERS)}
                sx={{ flexShrink: 0 }}
                data-testid="model-picker-clear-filters-btn"
              >
                Clear filters
              </Button>
            )}
          </Stack>
        )}

        <MenuItem onClick={() => void catalog.reload()} data-testid="model-picker-reload">
          <Typography level="body-xs" textColor="text.tertiary">
            Refresh list
          </Typography>
        </MenuItem>
      </Menu>
      {/* Portals out of the Dropdown; it opens once the row's click has closed the menu. */}
      {pending && modelId && pending.group.leavesDevice && (
        <LeaveDeviceDialog
          where={whereModelRuns(modelId, current, options.servers)}
          to={pending.model}
          copy={pending.group.leavesDevice}
          onConfirm={() => {
            setPendingSwitch(null);
            apply(pending.model, pending.group);
          }}
          onCancel={() => setPendingSwitch(null)}
        />
      )}
    </Dropdown>
  );
}
