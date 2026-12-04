import { useState } from 'react';
import Button from '@mui/joy/Button';
import Dropdown from '@mui/joy/Dropdown';
import Menu from '@mui/joy/Menu';
import MenuButton from '@mui/joy/MenuButton';
import MenuItem from '@mui/joy/MenuItem';
import Modal from '@mui/joy/Modal';
import ModalDialog from '@mui/joy/ModalDialog';
import Option from '@mui/joy/Option';
import Select from '@mui/joy/Select';
import Stack from '@mui/joy/Stack';
import Textarea from '@mui/joy/Textarea';
import Typography from '@mui/joy/Typography';
import type { MarketingState } from '@shared/marketing';
import { studioColor } from '../design/studioTokens';
import { APPROVED_STATUSES, makePostsBlockedReason } from './ProductsStrip';
import type { MarketingAct } from './useMarketing';

/** Must match the note limit of marketingMakePostsSchema in shared/marketing.ts. */
const NOTE_MAX_LENGTH = 500;

function FromProductDialog({ state, act, onClose }: { state: MarketingState; act: MarketingAct; onClose: () => void }) {
  const choices = state.products.filter(product => product.enabled && APPROVED_STATUSES.includes(product.status));
  const [productId, setProductId] = useState<string | null>(choices[0]?.id ?? null);
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

  const chosen = choices.find(product => product.id === productId);
  const blocked = chosen ? makePostsBlockedReason(chosen, state) : null;

  const runNow = async () => {
    if (!chosen || blocked) return;
    setBusy(true);
    setMessage(null);
    const trimmed = note.trim();
    const result = await act('makePosts', { productId: chosen.id, ...(trimmed ? { note: trimmed } : {}) });
    setBusy(false);
    if (result.ok) return onClose();
    setMessage(result.message);
  };

  return (
    <Modal open onClose={onClose}>
      <ModalDialog sx={{ maxWidth: 480, width: '100%' }} data-testid="studio-productions-from-product-dialog">
        <Typography level="title-md">From your product</Typography>
        {choices.length === 0 ? (
          <Typography level="body-sm" sx={{ color: studioColor('text-secondary') }}>
            No product is ready. Turn one on in the Products list first.
          </Typography>
        ) : (
          <Stack spacing={1.25}>
            <Select
              value={productId}
              onChange={(_event, value) => setProductId(value)}
              slotProps={{ button: { 'aria-label': 'Product' } }}
              data-testid="studio-productions-from-product-select"
            >
              {choices.map(product => (
                <Option key={product.id} value={product.id}>
                  {product.name}
                </Option>
              ))}
            </Select>
            <Textarea
              minRows={2}
              placeholder="Add a note (optional)"
              value={note}
              onChange={event => setNote(event.target.value)}
              slotProps={{ textarea: { maxLength: NOTE_MAX_LENGTH, 'aria-label': 'Note' } }}
              data-testid="studio-productions-from-product-note"
            />
          </Stack>
        )}
        {blocked && (
          <Typography
            level="body-sm"
            sx={{ color: studioColor('text-secondary') }}
            data-testid="studio-productions-from-product-blocked"
          >
            {blocked}
          </Typography>
        )}
        {message && (
          <Typography
            level="body-sm"
            sx={{ color: studioColor('danger') }}
            data-testid="studio-productions-from-product-error"
          >
            {message}
          </Typography>
        )}
        <Stack direction="row" spacing={1} justifyContent="flex-end">
          <Button variant="plain" color="neutral" onClick={onClose}>
            Cancel
          </Button>
          <Button
            loading={busy}
            disabled={!chosen || blocked !== null}
            onClick={() => void runNow()}
            data-testid="studio-productions-from-product-run-btn"
          >
            Run now
          </Button>
        </Stack>
      </ModalDialog>
    </Modal>
  );
}

/** The "New production" menu. Only the product-marketing experiment adds it; creating by hand stays on the web. */
export function NewProductionMenu({ state, act }: { state: MarketingState; act: MarketingAct }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Dropdown>
        <MenuButton size="sm" variant="outlined" color="neutral" data-testid="studio-productions-new-menu">
          New production
        </MenuButton>
        <Menu placement="bottom-start">
          <MenuItem onClick={() => setOpen(true)} data-testid="studio-productions-from-product-item">
            From your product
          </MenuItem>
        </Menu>
      </Dropdown>
      {open && <FromProductDialog state={state} act={act} onClose={() => setOpen(false)} />}
    </>
  );
}
