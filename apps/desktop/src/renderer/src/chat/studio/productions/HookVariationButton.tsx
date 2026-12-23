import { useState, type FormEvent } from 'react';
import Button from '@mui/joy/Button';
import DialogTitle from '@mui/joy/DialogTitle';
import FormControl from '@mui/joy/FormControl';
import FormLabel from '@mui/joy/FormLabel';
import Input from '@mui/joy/Input';
import Modal from '@mui/joy/Modal';
import ModalDialog from '@mui/joy/ModalDialog';
import Option from '@mui/joy/Option';
import Select from '@mui/joy/Select';
import Stack from '@mui/joy/Stack';
import Textarea from '@mui/joy/Textarea';
import Typography from '@mui/joy/Typography';
import type { StudioCompositionResponse } from '@bike4mind/common';
import type { ProductionDetail, ProductionsEditingApi } from '@shared/productions';
import { studioColor } from '../design/studioTokens';
import { hookVariationBody } from './hookVariation';
import { call } from './useProductions';

function HookVariationDialog({
  api,
  source,
  onCreated,
  onClose,
}: {
  api: Pick<ProductionsEditingApi, 'variation'>;
  source: () => StudioCompositionResponse;
  onCreated: (copy: ProductionDetail) => void;
  onClose: () => void;
}) {
  const [initial] = useState(source);
  const opening = initial.shots[0];
  const [title, setTitle] = useState(`${initial.title} (new hook)`);
  const [openingLine, setOpeningLine] = useState(opening?.title ?? '');
  const [openingPrompt, setOpeningPrompt] = useState(opening?.prompt ?? '');
  const [openingTake, setOpeningTake] = useState(opening?.chosenFileId ?? '');
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!title.trim() || creating) return;
    setCreating(true);
    setError(null);
    const body = hookVariationBody(initial, {
      title,
      openingLine,
      openingPrompt,
      openingTakeFileId: openingTake || undefined,
    });
    const result = await call(() => api.variation({ body, fromId: initial.id }));
    setCreating(false);
    if (result.ok) onCreated(result.value);
    else setError(result.error.message);
  };

  return (
    <Modal open onClose={creating ? undefined : onClose}>
      <ModalDialog sx={{ width: 480, maxWidth: '100%' }} data-testid="production-hook-variation-dialog">
        <DialogTitle>New hook variation</DialogTitle>
        <Typography level="body-sm" sx={{ color: studioColor('text-secondary') }}>
          Makes a copy of this production with a different opening shot, to test which hook works best.
        </Typography>
        <Stack component="form" spacing={1.25} onSubmit={event => void submit(event)}>
          <FormControl size="sm">
            <FormLabel>Title</FormLabel>
            <Input
              value={title}
              onChange={event => setTitle(event.target.value)}
              slotProps={{ input: { maxLength: 200, 'data-testid': 'production-hook-variation-title-input' } }}
            />
          </FormControl>
          {opening && (
            <>
              <FormControl size="sm">
                <FormLabel>Opening line</FormLabel>
                <Input
                  value={openingLine}
                  onChange={event => setOpeningLine(event.target.value)}
                  slotProps={{ input: { 'data-testid': 'production-hook-variation-line-input' } }}
                />
              </FormControl>
              <FormControl size="sm">
                <FormLabel>Opening prompt</FormLabel>
                <Textarea
                  minRows={2}
                  value={openingPrompt}
                  onChange={event => setOpeningPrompt(event.target.value)}
                  slotProps={{ textarea: { 'data-testid': 'production-hook-variation-prompt-input' } }}
                />
              </FormControl>
              {opening.fileIds.length > 1 && (
                <FormControl size="sm">
                  <FormLabel>Opening take</FormLabel>
                  <Select
                    value={openingTake}
                    onChange={(_event, next) => next && setOpeningTake(next)}
                    data-testid="production-hook-variation-take-select"
                  >
                    {opening.fileIds.map((fileId, index) => (
                      <Option key={fileId} value={fileId}>
                        Take {index + 1}
                      </Option>
                    ))}
                  </Select>
                </FormControl>
              )}
            </>
          )}
          {error && (
            <Typography
              level="body-sm"
              sx={{ color: studioColor('danger') }}
              data-testid="production-hook-variation-error"
            >
              {error}
            </Typography>
          )}
          <Stack direction="row" spacing={1} justifyContent="flex-end">
            <Button variant="plain" color="neutral" size="sm" disabled={creating} onClick={onClose}>
              Cancel
            </Button>
            <Button
              type="submit"
              size="sm"
              loading={creating}
              disabled={!title.trim()}
              data-testid="production-hook-variation-create-btn"
            >
              Create variation
            </Button>
          </Stack>
        </Stack>
      </ModalDialog>
    </Modal>
  );
}

/** Opens the hook-variation dialog; the copy is built from the editor's current drafts when it opens. */
export function HookVariationButton({
  api,
  source,
  disabled,
  onCreated,
}: {
  api: Pick<ProductionsEditingApi, 'variation'>;
  source: () => StudioCompositionResponse;
  disabled: boolean;
  onCreated: (copy: ProductionDetail) => void;
}) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button
        size="sm"
        variant="outlined"
        color="neutral"
        disabled={disabled}
        onClick={() => setOpen(true)}
        data-testid="production-hook-variation-btn"
      >
        Hook variation
      </Button>
      {open && (
        <HookVariationDialog
          api={api}
          source={source}
          onCreated={copy => {
            setOpen(false);
            onCreated(copy);
          }}
          onClose={() => setOpen(false)}
        />
      )}
    </>
  );
}
