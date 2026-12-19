import { memo, useCallback, useMemo, useState } from 'react';
import Alert from '@mui/joy/Alert';
import Box from '@mui/joy/Box';
import Button from '@mui/joy/Button';
import Checkbox from '@mui/joy/Checkbox';
import FormControl from '@mui/joy/FormControl';
import FormHelperText from '@mui/joy/FormHelperText';
import FormLabel from '@mui/joy/FormLabel';
import Input from '@mui/joy/Input';
import Option from '@mui/joy/Option';
import Select from '@mui/joy/Select';
import Stack from '@mui/joy/Stack';
import Typography from '@mui/joy/Typography';
import type { BobApi, BobCustomPanel, BobFailure } from '@shared/bob';
import { thinScrollbarSx } from '../layout';
import {
  BOB_PACKS,
  DEFAULT_PACK_ID,
  PANEL_READERS_MAX,
  PANEL_READERS_MIN,
  SHIPPED_READERS,
  baseLabel,
  findPack,
  readerNameOf,
  readerNamesOf,
  shippedReaderName,
} from './bobCatalog';
import { BobLoading } from './BobFrame';
import { FailureAlert, fieldErrorOf } from './bobForms';
import {
  BOB_RADIUS,
  BOB_TYPE,
  BOB_WIDTH,
  bobCardGridSx,
  bobDangerButtonSx,
  bobPageCardSx,
  bobPrimaryButtonSx,
  bobSecondaryButtonSx,
} from './bobStyles';
import { messageOf, type BobLists } from './useBobLists';

interface PanelDraft {
  id?: string;
  name: string;
  basedOn: string;
  readers: string[];
}

const draftOf = (panel?: BobCustomPanel): PanelDraft =>
  panel
    ? { id: panel.id, name: panel.name, basedOn: panel.basedOn, readers: [...panel.readers] }
    : { name: '', basedOn: DEFAULT_PACK_ID, readers: [...(findPack(DEFAULT_PACK_ID)?.readers ?? [])] };

const sameList = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && a.every((id, index) => id === b[index]);

const failed = (error: unknown): BobFailure => ({ ok: false, kind: 'failed', error: messageOf(error) });

const checkboxSx = {
  '& .MuiCheckbox-checkbox.Mui-checked, &.Mui-checked .MuiCheckbox-checkbox': {
    bgcolor: 'var(--bob-accent-fill)',
    borderColor: 'var(--bob-accent-fill)',
    color: 'var(--bob-accent-ink)',
  },
};

const smallButtonSx = { minHeight: '1.75rem', fontSize: '0.875rem' };

function PanelEditor({
  api,
  lists,
  initial,
  onDone,
}: {
  api: BobApi;
  lists: BobLists;
  initial: PanelDraft;
  onDone: () => void;
}) {
  const [draft, setDraft] = useState(initial);
  const [filter, setFilter] = useState('');
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState<BobFailure | null>(null);

  const options = useMemo(
    () => [
      ...(lists.readers ?? []).map(reader => ({
        id: reader.id,
        name: reader.name,
        note: `Yours, from ${shippedReaderName(reader.copiedFrom)}`,
      })),
      ...SHIPPED_READERS.map(reader => ({ id: reader.id, name: reader.name, note: reader.pack })),
    ],
    [lists.readers]
  );
  const needle = filter.trim().toLowerCase();
  const shown = needle
    ? options.filter(option => `${option.name} ${option.note}`.toLowerCase().includes(needle))
    : options;
  const chosen = new Set(draft.readers);
  const count = draft.readers.length;

  const toggle = (id: string) =>
    setDraft(current => ({
      ...current,
      readers: current.readers.includes(id)
        ? current.readers.filter(reader => reader !== id)
        : current.readers.length >= PANEL_READERS_MAX
          ? current.readers
          : [...current.readers, id],
    }));

  // A roster still equal to its base's follows a new base; one the user changed is kept.
  const setBase = (basedOn: string) =>
    setDraft(current => {
      const before = findPack(current.basedOn)?.readers ?? [];
      const next = findPack(basedOn)?.readers;
      return { ...current, basedOn, readers: next && sameList(current.readers, before) ? [...next] : current.readers };
    });

  const canSave = !saving && draft.name.trim().length > 0 && count >= PANEL_READERS_MIN && count <= PANEL_READERS_MAX;

  const save = async () => {
    setSaving(true);
    setFailure(null);
    let result: Awaited<ReturnType<BobApi['savePanel']>>;
    try {
      result = await api.savePanel({
        ...(draft.id ? { id: draft.id } : {}),
        name: draft.name.trim(),
        basedOn: draft.basedOn,
        readers: draft.readers,
      });
    } catch (error) {
      result = failed(error);
    }
    setSaving(false);
    if (!result.ok) {
      setFailure(result);
      return;
    }
    const saved = result.panel;
    lists.updatePanels(panels =>
      draft.id ? panels.map(panel => (panel.id === saved.id ? saved : panel)) : [saved, ...panels]
    );
    onDone();
  };

  const nameError = fieldErrorOf(failure, 'name');
  const baseError = fieldErrorOf(failure, 'basedOn');
  const readersError = fieldErrorOf(failure, 'readers');

  return (
    <Stack spacing={2} data-testid="bob-panel-editor" sx={{ maxWidth: BOB_WIDTH.prose, mx: 'auto', width: '100%' }}>
      <Box component="h2" sx={{ ...BOB_TYPE.noticeTitle, m: 0 }}>
        {draft.id ? 'Edit panel' : 'New panel'}
      </Box>
      <FormControl error={!!nameError}>
        <FormLabel>Name</FormLabel>
        <Input
          value={draft.name}
          disabled={saving}
          onChange={event => setDraft(current => ({ ...current, name: event.target.value }))}
          slotProps={{ input: { 'data-testid': 'bob-panel-name-input', 'aria-label': 'Panel name', maxLength: 150 } }}
        />
        {nameError && <FormHelperText>{nameError}</FormHelperText>}
      </FormControl>
      <FormControl error={!!baseError}>
        <FormLabel>Based on</FormLabel>
        <Select
          value={draft.basedOn}
          disabled={saving}
          onChange={(_event, value) => value && setBase(value)}
          data-testid="bob-panel-base-select"
        >
          {draft.basedOn === 'own' && <Option value="own">{baseLabel('own')}</Option>}
          {BOB_PACKS.map(pack => (
            <Option key={pack.id} value={pack.id} data-testid={`bob-panel-base-option-${pack.id}`}>
              {pack.label}
            </Option>
          ))}
        </Select>
        <FormHelperText>{baseError ?? 'The readers judge the actions of the panel yours is based on.'}</FormHelperText>
      </FormControl>
      <Stack spacing={0.5} role="group" aria-label="Readers">
        <Typography level="title-sm">Readers</Typography>
        <Typography
          level="body-xs"
          sx={{ fontSize: '0.75rem', fontWeight: 600, color: 'var(--bob-ink-2)' }}
          data-testid="bob-panel-reader-count"
        >
          {`${count} of ${PANEL_READERS_MAX} readers. A panel takes ${PANEL_READERS_MIN} to ${PANEL_READERS_MAX}.`}
        </Typography>
        <Input
          size="sm"
          value={filter}
          placeholder="Find a reader"
          onChange={event => setFilter(event.target.value)}
          sx={{ my: 1 }}
          slotProps={{ input: { 'data-testid': 'bob-panel-reader-filter', 'aria-label': 'Find a reader' } }}
        />
        <Box
          sx={{
            maxHeight: '16rem',
            overflowY: 'auto',
            bgcolor: 'var(--bob-panel-2)',
            borderRadius: BOB_RADIUS.button,
            py: 1.5,
            px: 1.75,
            ...thinScrollbarSx,
          }}
        >
          <Stack spacing={0.75}>
            {shown.map(option => (
              <Checkbox
                key={option.id}
                size="sm"
                checked={chosen.has(option.id)}
                sx={checkboxSx}
                disabled={saving || (!chosen.has(option.id) && count >= PANEL_READERS_MAX)}
                onChange={() => toggle(option.id)}
                label={`${option.name} - ${option.note}`}
                slotProps={{ input: { 'data-testid': `bob-panel-reader-${option.id}` } }}
              />
            ))}
          </Stack>
        </Box>
        {readersError && (
          <FormControl error>
            <FormHelperText>{readersError}</FormHelperText>
          </FormControl>
        )}
      </Stack>
      <FailureAlert failure={failure} fields={['name', 'basedOn', 'readers']} testId="bob-panel-save-error" />
      <Stack direction="row" spacing={1}>
        <Button onClick={() => void save()} loading={saving} disabled={!canSave} data-testid="bob-panel-save-btn">
          Save panel
        </Button>
        <Button variant="plain" color="neutral" onClick={onDone} disabled={saving} data-testid="bob-panel-cancel-btn">
          Cancel
        </Button>
      </Stack>
    </Stack>
  );
}

const PanelRow = memo(function PanelRow({
  panel,
  names,
  confirming,
  deleting,
  onEdit,
  onAskDelete,
  onDelete,
  onKeep,
}: {
  panel: BobCustomPanel;
  names: Map<string, string>;
  confirming: boolean;
  deleting: boolean;
  onEdit: (panel: BobCustomPanel) => void;
  onAskDelete: (id: string) => void;
  onDelete: (id: string) => void;
  onKeep: () => void;
}) {
  return (
    <Box sx={bobPageCardSx} data-testid={`bob-panel-row-${panel.id}`}>
      <Box sx={{ minWidth: 0 }}>
        <Box sx={{ ...BOB_TYPE.cardTitle, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
          {panel.name}
        </Box>
        <Box
          sx={{
            ...BOB_TYPE.small,
            color: 'var(--bob-ink-2)',
            mt: 0.5,
            display: '-webkit-box',
            WebkitLineClamp: 2,
            WebkitBoxOrient: 'vertical',
            overflow: 'hidden',
          }}
        >
          {`${baseLabel(panel.basedOn)}. ${panel.readers.map(id => readerNameOf(id, names)).join(', ')}`}
        </Box>
      </Box>
      <Stack direction="row" spacing={1} sx={{ mt: 'auto' }}>
        {confirming ? (
          <>
            <Button
              size="sm"
              color="danger"
              loading={deleting}
              sx={{ ...bobDangerButtonSx, ...smallButtonSx }}
              onClick={() => onDelete(panel.id)}
              data-testid={`bob-panel-delete-confirm-btn-${panel.id}`}
            >
              Delete
            </Button>
            <Button
              size="sm"
              variant="plain"
              color="neutral"
              disabled={deleting}
              onClick={onKeep}
              data-testid={`bob-panel-delete-keep-btn-${panel.id}`}
            >
              Keep
            </Button>
          </>
        ) : (
          <>
            <Button
              size="sm"
              variant="plain"
              color="neutral"
              sx={{ ...bobSecondaryButtonSx, ...smallButtonSx }}
              onClick={() => onEdit(panel)}
              data-testid={`bob-panel-edit-btn-${panel.id}`}
            >
              Edit
            </Button>
            <Button
              size="sm"
              variant="plain"
              color="danger"
              sx={{ color: 'var(--bob-error)', ...smallButtonSx }}
              onClick={() => onAskDelete(panel.id)}
              data-testid={`bob-panel-delete-btn-${panel.id}`}
            >
              Delete
            </Button>
          </>
        )}
      </Stack>
    </Box>
  );
});

/** The selected account's custom panels: list, create, edit and delete. */
export function BobPanels({ api, lists }: { api: BobApi; lists: BobLists }) {
  const [editing, setEditing] = useState<PanelDraft | null>(null);
  const [confirming, setConfirming] = useState<string | null>(null);
  const [deleting, setDeleting] = useState<string | null>(null);
  const [failure, setFailure] = useState<BobFailure | null>(null);
  const names = useMemo(() => readerNamesOf(lists.readers), [lists.readers]);
  const { updatePanels } = lists;

  const remove = useCallback(
    async (id: string) => {
      setDeleting(id);
      setFailure(null);
      let result: Awaited<ReturnType<BobApi['deletePanel']>>;
      try {
        result = await api.deletePanel({ id });
      } catch (error) {
        result = failed(error);
      }
      setDeleting(null);
      setConfirming(null);
      if (!result.ok) {
        setFailure(result);
        return;
      }
      updatePanels(panels => panels.filter(panel => panel.id !== id));
    },
    [api, updatePanels]
  );
  const onDelete = useCallback((id: string) => void remove(id), [remove]);
  const onEdit = useCallback((panel: BobCustomPanel) => setEditing(draftOf(panel)), []);
  const onKeep = useCallback(() => setConfirming(null), []);

  if (editing) {
    return <PanelEditor api={api} lists={lists} initial={editing} onDone={() => setEditing(null)} />;
  }

  return (
    <Stack spacing={2} data-testid="bob-panels" sx={{ width: '100%' }}>
      <Box sx={{ display: 'flex', flexWrap: 'wrap', alignItems: 'flex-end', justifyContent: 'space-between', gap: 2 }}>
        <Box sx={{ minWidth: 0 }}>
          <Box component="h1" sx={{ ...BOB_TYPE.pageTitle, m: 0 }}>
            Your panels
          </Box>
          <Box sx={{ ...BOB_TYPE.bodyLg, color: 'var(--bob-ink-2)', mt: 1 }}>
            Saved for the selected account. Pick one on the start screen to read a site with it.
          </Box>
        </Box>
        <Button sx={bobPrimaryButtonSx} onClick={() => setEditing(draftOf())} data-testid="bob-panels-new-btn">
          New panel
        </Button>
      </Box>
      {lists.error && (
        <Alert
          color="danger"
          variant="outlined"
          sx={{ bgcolor: 'var(--bob-panel)', color: 'var(--bob-ink)', borderRadius: BOB_RADIUS.lg }}
          data-testid="bob-panels-error"
          endDecorator={
            <Button
              size="sm"
              variant="plain"
              color="danger"
              onClick={lists.reload}
              data-testid="bob-panels-error-retry-btn"
            >
              Try again
            </Button>
          }
        >
          {lists.error}
        </Alert>
      )}
      <FailureAlert failure={failure} fields={[]} testId="bob-panel-delete-error" />
      {lists.panels === null ? (
        <BobLoading label="Loading panels" testId="bob-panels-loading" />
      ) : lists.panels.length === 0 ? (
        <Box
          sx={{
            ...bobPageCardSx,
            alignItems: 'center',
            textAlign: 'center',
            border: '1px dashed var(--bob-line)',
          }}
        >
          <Box sx={{ ...BOB_TYPE.body, color: 'var(--bob-ink-2)' }} data-testid="bob-panels-empty">
            No panels yet. A panel is your own roster of readers on one of Bob's panels.
          </Box>
          <Button sx={bobPrimaryButtonSx} onClick={() => setEditing(draftOf())} data-testid="bob-panels-empty-new-btn">
            New panel
          </Button>
        </Box>
      ) : (
        <Box sx={bobCardGridSx('18.75rem')}>
          {lists.panels.map(panel => (
            <PanelRow
              key={panel.id}
              panel={panel}
              names={names}
              confirming={confirming === panel.id}
              deleting={deleting === panel.id}
              onEdit={onEdit}
              onAskDelete={setConfirming}
              onDelete={onDelete}
              onKeep={onKeep}
            />
          ))}
        </Box>
      )}
    </Stack>
  );
}
