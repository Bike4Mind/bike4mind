import { memo, useCallback, useState } from 'react';
import Alert from '@mui/joy/Alert';
import Box from '@mui/joy/Box';
import Button from '@mui/joy/Button';
import FormControl from '@mui/joy/FormControl';
import FormHelperText from '@mui/joy/FormHelperText';
import FormLabel from '@mui/joy/FormLabel';
import Input from '@mui/joy/Input';
import Option from '@mui/joy/Option';
import Select from '@mui/joy/Select';
import Stack from '@mui/joy/Stack';
import Textarea from '@mui/joy/Textarea';
import Typography from '@mui/joy/Typography';
import type { BobApi, BobConnection, BobCustomReader, BobFailure, BobReaderFields } from '@shared/bob';
import { BobLoading } from './BobFrame';
import { SHIPPED_READERS, shippedReaderName } from './bobCatalog';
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

const TEXT_FIELDS = [
  { key: 'name', label: 'Name', max: 150 },
  { key: 'role', label: 'Role', max: 300 },
  { key: 'job', label: 'What they came to do', max: 300 },
  { key: 'voice', label: 'How they talk', max: 300 },
  { key: 'mood', label: 'Mood', max: 150 },
] as const;

type TextKey = (typeof TEXT_FIELDS)[number]['key'];

interface ReaderDraft {
  id?: string;
  copiedFrom: string;
  text: Record<TextKey, string>;
  age: string;
  connection: BobConnection | '';
  blindSpots: string;
}

const CONNECTIONS: readonly BobConnection[] = ['fast', 'average', 'slow'];
const isConnection = (value: unknown): value is BobConnection => CONNECTIONS.includes(value as BobConnection);

const draftOf = (reader?: BobCustomReader): ReaderDraft => ({
  ...(reader ? { id: reader.id } : {}),
  copiedFrom: reader?.copiedFrom ?? SHIPPED_READERS[0].id,
  text: {
    name: reader?.name ?? '',
    role: reader?.role ?? '',
    job: reader?.job ?? '',
    voice: reader?.voice ?? '',
    mood: reader?.mood ?? '',
  },
  age: reader?.age != null ? String(reader.age) : '',
  connection: isConnection(reader?.connection) ? reader.connection : '',
  blindSpots: (reader?.blindSpots ?? []).join('\n'),
});

/** The fields the user filled in; a new reader keeps the original's for the rest. */
function fieldsOf(draft: ReaderDraft): BobReaderFields {
  const fields: BobReaderFields = {};
  for (const { key } of TEXT_FIELDS) {
    const value = draft.text[key].trim();
    if (value) fields[key] = value;
  }
  const age = Number(draft.age);
  if (draft.age.trim() && Number.isInteger(age)) fields.age = age;
  if (draft.connection) fields.connection = draft.connection;
  const spots = draft.blindSpots
    .split('\n')
    .map(line => line.trim())
    .filter(Boolean);
  if (spots.length) fields.blindSpots = spots;
  return fields;
}

const failed = (error: unknown): BobFailure => ({ ok: false, kind: 'failed', error: messageOf(error) });

const smallButtonSx = { minHeight: '1.75rem', fontSize: '0.875rem' };

function ReaderEditor({
  api,
  lists,
  initial,
  onDone,
}: {
  api: BobApi;
  lists: BobLists;
  initial: ReaderDraft;
  onDone: () => void;
}) {
  const [draft, setDraft] = useState(initial);
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState<BobFailure | null>(null);
  const editing = draft.id !== undefined;

  const save = async () => {
    setSaving(true);
    setFailure(null);
    const fields = fieldsOf(draft);
    let result: Awaited<ReturnType<BobApi['saveReader']>>;
    try {
      result = await api.saveReader(
        draft.id !== undefined ? { id: draft.id, fields } : { copiedFrom: draft.copiedFrom, fields }
      );
    } catch (error) {
      result = failed(error);
    }
    setSaving(false);
    if (!result.ok) {
      setFailure(result);
      return;
    }
    const saved = result.reader;
    lists.updateReaders(readers =>
      editing ? readers.map(reader => (reader.id === saved.id ? saved : reader)) : [saved, ...readers]
    );
    onDone();
  };

  const ageError = fieldErrorOf(failure, 'age');
  const connectionError = fieldErrorOf(failure, 'connection');
  const spotsError = fieldErrorOf(failure, 'blindSpots');
  const copyError = fieldErrorOf(failure, 'copiedFrom');

  return (
    <Stack spacing={2} data-testid="bob-reader-editor" sx={{ maxWidth: BOB_WIDTH.prose, mx: 'auto', width: '100%' }}>
      <Box component="h2" sx={{ ...BOB_TYPE.noticeTitle, m: 0 }}>
        {editing ? 'Edit reader' : 'New reader'}
      </Box>
      <FormControl error={!!copyError}>
        <FormLabel>Copied from</FormLabel>
        {editing ? (
          <Typography level="body-sm">{shippedReaderName(draft.copiedFrom)}</Typography>
        ) : (
          <Select
            value={draft.copiedFrom}
            disabled={saving}
            onChange={(_event, value) => value && setDraft(current => ({ ...current, copiedFrom: value }))}
            data-testid="bob-reader-copy-select"
          >
            {SHIPPED_READERS.map(reader => (
              <Option key={reader.id} value={reader.id}>
                {`${reader.name} - ${reader.pack}`}
              </Option>
            ))}
          </Select>
        )}
        <FormHelperText>
          {copyError ?? "A reader of yours starts as a copy of one of Bob's. Fields left empty keep the original's."}
        </FormHelperText>
      </FormControl>
      {TEXT_FIELDS.map(({ key, label, max }) => {
        const error = fieldErrorOf(failure, key);
        return (
          <FormControl key={key} error={!!error}>
            <FormLabel>{label}</FormLabel>
            <Input
              value={draft.text[key]}
              disabled={saving}
              onChange={event =>
                setDraft(current => ({ ...current, text: { ...current.text, [key]: event.target.value } }))
              }
              slotProps={{ input: { 'data-testid': `bob-reader-${key}-input`, 'aria-label': label, maxLength: max } }}
            />
            {error && <FormHelperText>{error}</FormHelperText>}
          </FormControl>
        );
      })}
      <Stack direction="row" spacing={1.5}>
        <FormControl error={!!ageError} sx={{ width: '8rem' }}>
          <FormLabel>Age</FormLabel>
          <Input
            type="number"
            value={draft.age}
            disabled={saving}
            onChange={event => setDraft(current => ({ ...current, age: event.target.value }))}
            slotProps={{ input: { 'data-testid': 'bob-reader-age-input', 'aria-label': 'Age', min: 16, max: 100 } }}
          />
          {ageError && <FormHelperText>{ageError}</FormHelperText>}
        </FormControl>
        <FormControl error={!!connectionError} sx={{ flex: 1 }}>
          <FormLabel>Connection</FormLabel>
          <Select
            value={draft.connection || null}
            placeholder="As the original"
            disabled={saving}
            onChange={(_event, value) => setDraft(current => ({ ...current, connection: value ?? '' }))}
            data-testid="bob-reader-connection-select"
          >
            {CONNECTIONS.map(value => (
              <Option key={value} value={value}>
                {value.charAt(0).toUpperCase() + value.slice(1)}
              </Option>
            ))}
          </Select>
          {connectionError && <FormHelperText>{connectionError}</FormHelperText>}
        </FormControl>
      </Stack>
      <FormControl error={!!spotsError}>
        <FormLabel>Blind spots</FormLabel>
        <Textarea
          minRows={2}
          value={draft.blindSpots}
          disabled={saving}
          onChange={event => setDraft(current => ({ ...current, blindSpots: event.target.value }))}
          slotProps={{ textarea: { 'data-testid': 'bob-reader-blindspots-input', 'aria-label': 'Blind spots' } }}
        />
        <FormHelperText>{spotsError ?? 'One per line, up to five.'}</FormHelperText>
      </FormControl>
      <FailureAlert
        failure={failure}
        fields={['copiedFrom', 'age', 'connection', 'blindSpots', ...TEXT_FIELDS.map(field => field.key)]}
        testId="bob-reader-save-error"
      />
      <Stack direction="row" spacing={1}>
        <Button
          onClick={() => void save()}
          loading={saving}
          disabled={saving || (editing ? false : !draft.text.name.trim())}
          data-testid="bob-reader-save-btn"
        >
          Save reader
        </Button>
        <Button variant="plain" color="neutral" onClick={onDone} disabled={saving} data-testid="bob-reader-cancel-btn">
          Cancel
        </Button>
      </Stack>
    </Stack>
  );
}

const ReaderRow = memo(function ReaderRow({
  reader,
  confirming,
  deleting,
  onEdit,
  onAskDelete,
  onDelete,
  onKeep,
}: {
  reader: BobCustomReader;
  confirming: boolean;
  deleting: boolean;
  onEdit: (reader: BobCustomReader) => void;
  onAskDelete: (id: string) => void;
  onDelete: (id: string) => void;
  onKeep: () => void;
}) {
  return (
    <Box sx={{ ...bobPageCardSx, p: 2.25, gap: 1.5 }} data-testid={`bob-reader-row-${reader.id}`}>
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 1.5, minWidth: 0 }}>
        <Box
          aria-hidden
          sx={{
            flex: 'none',
            width: '2.5rem',
            height: '2.5rem',
            borderRadius: '50%',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            bgcolor: 'var(--bob-panel-2)',
            fontSize: '1rem',
            fontWeight: 700,
          }}
        >
          {[...reader.name.trim()][0]?.toUpperCase() ?? '?'}
        </Box>
        <Box sx={{ minWidth: 0 }}>
          <Box sx={{ ...BOB_TYPE.cardTitle, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
            {reader.name}
          </Box>
          <Box
            sx={{
              ...BOB_TYPE.small,
              color: 'var(--bob-ink-2)',
              display: '-webkit-box',
              WebkitLineClamp: 2,
              WebkitBoxOrient: 'vertical',
              overflow: 'hidden',
            }}
          >
            {[reader.role, `copied from ${shippedReaderName(reader.copiedFrom)}`].filter(Boolean).join('. ')}
          </Box>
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
              onClick={() => onDelete(reader.id)}
              data-testid={`bob-reader-delete-confirm-btn-${reader.id}`}
            >
              Delete
            </Button>
            <Button
              size="sm"
              variant="plain"
              color="neutral"
              disabled={deleting}
              onClick={onKeep}
              data-testid={`bob-reader-delete-keep-btn-${reader.id}`}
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
              onClick={() => onEdit(reader)}
              data-testid={`bob-reader-edit-btn-${reader.id}`}
            >
              Edit
            </Button>
            <Button
              size="sm"
              variant="plain"
              color="danger"
              sx={{ color: 'var(--bob-error)', ...smallButtonSx }}
              onClick={() => onAskDelete(reader.id)}
              data-testid={`bob-reader-delete-btn-${reader.id}`}
            >
              Delete
            </Button>
          </>
        )}
      </Stack>
    </Box>
  );
});

/** The selected account's custom readers: list, create, edit and delete. */
export function BobReaders({ api, lists }: { api: BobApi; lists: BobLists }) {
  const [editing, setEditing] = useState<ReaderDraft | null>(null);
  const [confirming, setConfirming] = useState<string | null>(null);
  const [deleting, setDeleting] = useState<string | null>(null);
  const [failure, setFailure] = useState<BobFailure | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const { updatePanels, updateReaders } = lists;

  const remove = useCallback(
    async (id: string) => {
      setDeleting(id);
      setFailure(null);
      setNotice(null);
      let result: Awaited<ReturnType<BobApi['deleteReader']>>;
      try {
        result = await api.deleteReader({ id });
      } catch (error) {
        result = failed(error);
      }
      setDeleting(null);
      setConfirming(null);
      if (!result.ok) {
        setFailure(result);
        return;
      }
      updateReaders(readers => readers.filter(reader => reader.id !== id));
      if (result.panels.length) {
        const pulled = new Set(result.panels.map(panel => panel.id));
        updatePanels(panels =>
          panels.map(panel =>
            pulled.has(panel.id) ? { ...panel, readers: panel.readers.filter(r => r !== id) } : panel
          )
        );
        setNotice(`Also taken out of ${result.panels.map(panel => panel.name).join(', ')}.`);
      }
    },
    [api, updatePanels, updateReaders]
  );
  const onDelete = useCallback((id: string) => void remove(id), [remove]);
  const onEdit = useCallback((reader: BobCustomReader) => setEditing(draftOf(reader)), []);
  const onKeep = useCallback(() => setConfirming(null), []);

  if (editing) {
    return <ReaderEditor api={api} lists={lists} initial={editing} onDone={() => setEditing(null)} />;
  }

  return (
    <Stack spacing={2} data-testid="bob-readers" sx={{ width: '100%' }}>
      <Box sx={{ display: 'flex', flexWrap: 'wrap', alignItems: 'flex-end', justifyContent: 'space-between', gap: 2 }}>
        <Box sx={{ minWidth: 0 }}>
          <Box component="h1" sx={{ ...BOB_TYPE.pageTitle, m: 0 }}>
            Your readers
          </Box>
          <Box sx={{ ...BOB_TYPE.bodyLg, color: 'var(--bob-ink-2)', mt: 1 }}>
            Copies of Bob's readers with your edits, saved for the selected account.
          </Box>
        </Box>
        <Button sx={bobPrimaryButtonSx} onClick={() => setEditing(draftOf())} data-testid="bob-readers-new-btn">
          New reader
        </Button>
      </Box>
      {lists.error && (
        <Alert
          color="danger"
          variant="outlined"
          sx={{ bgcolor: 'var(--bob-panel)', color: 'var(--bob-ink)', borderRadius: BOB_RADIUS.lg }}
          data-testid="bob-readers-error"
          endDecorator={
            <Button
              size="sm"
              variant="plain"
              color="danger"
              onClick={lists.reload}
              data-testid="bob-readers-error-retry-btn"
            >
              Try again
            </Button>
          }
        >
          {lists.error}
        </Alert>
      )}
      <FailureAlert failure={failure} fields={[]} testId="bob-reader-delete-error" />
      {notice && (
        <Alert color="neutral" variant="soft" data-testid="bob-reader-delete-notice">
          {notice}
        </Alert>
      )}
      {lists.readers === null ? (
        <BobLoading label="Loading readers" testId="bob-readers-loading" />
      ) : lists.readers.length === 0 ? (
        <Box
          sx={{
            ...bobPageCardSx,
            alignItems: 'center',
            textAlign: 'center',
            border: '1px dashed var(--bob-line)',
          }}
        >
          <Box sx={{ ...BOB_TYPE.body, color: 'var(--bob-ink-2)' }} data-testid="bob-readers-empty">
            No readers yet. Copy one of Bob's readers and change who they are.
          </Box>
          <Button sx={bobPrimaryButtonSx} onClick={() => setEditing(draftOf())} data-testid="bob-readers-empty-new-btn">
            New reader
          </Button>
        </Box>
      ) : (
        <Box sx={bobCardGridSx('17.5rem')}>
          {lists.readers.map(reader => (
            <ReaderRow
              key={reader.id}
              reader={reader}
              confirming={confirming === reader.id}
              deleting={deleting === reader.id}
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
