import { memo, useCallback, useState } from 'react';
import Alert from '@mui/joy/Alert';
import Button from '@mui/joy/Button';
import CircularProgress from '@mui/joy/CircularProgress';
import FormControl from '@mui/joy/FormControl';
import FormHelperText from '@mui/joy/FormHelperText';
import FormLabel from '@mui/joy/FormLabel';
import Input from '@mui/joy/Input';
import Option from '@mui/joy/Option';
import Select from '@mui/joy/Select';
import Sheet from '@mui/joy/Sheet';
import Stack from '@mui/joy/Stack';
import Textarea from '@mui/joy/Textarea';
import Typography from '@mui/joy/Typography';
import type { BobApi, BobConnection, BobCustomReader, BobFailure, BobReaderFields } from '@shared/bob';
import { SHIPPED_READERS, shippedReaderName } from './bobCatalog';
import { FailureAlert, fieldErrorOf } from './bobForms';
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
    <Stack spacing={2} data-testid="bob-reader-editor">
      <Typography level="title-lg">{editing ? 'Edit reader' : 'New reader'}</Typography>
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
    <Sheet variant="outlined" sx={{ borderRadius: 'sm', p: 1.5 }} data-testid={`bob-reader-row-${reader.id}`}>
      <Stack direction="row" spacing={1.5} alignItems="center">
        <Stack sx={{ flex: 1, minWidth: 0 }}>
          <Typography level="title-sm" noWrap>
            {reader.name}
          </Typography>
          <Typography level="body-xs" textColor="text.tertiary" noWrap>
            {[reader.role, `copied from ${shippedReaderName(reader.copiedFrom)}`].filter(Boolean).join('. ')}
          </Typography>
        </Stack>
        {confirming ? (
          <>
            <Button
              size="sm"
              color="danger"
              loading={deleting}
              onClick={() => onDelete(reader.id)}
              data-testid={`bob-reader-delete-confirm-btn-${reader.id}`}
            >
              Delete
            </Button>
            <Button size="sm" variant="plain" color="neutral" disabled={deleting} onClick={onKeep}>
              Keep
            </Button>
          </>
        ) : (
          <>
            <Button
              size="sm"
              variant="outlined"
              color="neutral"
              onClick={() => onEdit(reader)}
              data-testid={`bob-reader-edit-btn-${reader.id}`}
            >
              Edit
            </Button>
            <Button
              size="sm"
              variant="plain"
              color="danger"
              onClick={() => onAskDelete(reader.id)}
              data-testid={`bob-reader-delete-btn-${reader.id}`}
            >
              Delete
            </Button>
          </>
        )}
      </Stack>
    </Sheet>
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
    <Stack spacing={2} data-testid="bob-readers">
      <Stack direction="row" alignItems="center" justifyContent="space-between">
        <Stack>
          <Typography level="title-lg">Your readers</Typography>
          <Typography level="body-sm" textColor="text.tertiary">
            Copies of Bob's readers with your edits, saved for the selected account.
          </Typography>
        </Stack>
        <Button size="sm" onClick={() => setEditing(draftOf())} data-testid="bob-readers-new-btn">
          New reader
        </Button>
      </Stack>
      {lists.error && (
        <Alert
          color="danger"
          variant="soft"
          data-testid="bob-readers-error"
          endDecorator={
            <Button size="sm" variant="soft" color="danger" onClick={lists.reload}>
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
        <CircularProgress size="sm" data-testid="bob-readers-loading" />
      ) : lists.readers.length === 0 ? (
        <Typography level="body-sm" textColor="text.tertiary" data-testid="bob-readers-empty">
          No readers yet. Copy one of Bob's readers and change who they are.
        </Typography>
      ) : (
        <Stack spacing={1}>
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
        </Stack>
      )}
    </Stack>
  );
}
