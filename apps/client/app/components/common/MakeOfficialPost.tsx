import { useId, useState, type FC, type FormEvent } from 'react';
import {
  Alert,
  Box,
  Button,
  DialogActions,
  FormControl,
  FormHelperText,
  FormLabel,
  Input,
  List,
  ListItem,
  Modal,
  ModalDialog,
  Typography,
} from '@mui/joy';
import LockOutlinedIcon from '@mui/icons-material/LockOutlined';
import VerifiedOutlinedIcon from '@mui/icons-material/VerifiedOutlined';
import { isAxiosError } from 'axios';
import { toast } from 'sonner';
import { SlugSchema, type PublishResult } from '@bike4mind/common';
import type { OfficialPublisherOrg } from '@client/app/hooks/useOfficialPublisherOrg';
import { convertToOfficialPost, isNotOrgPublisherError, toArtifactSharePath } from '@client/app/utils/publishApi';

/** Must match CONVERT_ERROR_CODES.addressTaken on the server. */
const ADDRESS_TAKEN = 'official_address_taken';

/** The passphrase or domain limit the page carries now; undefined when it could not be read. */
type CurrentGate = 'passphrase' | 'domain' | null | undefined;

type MakeOfficialPostProps = {
  page: PublishResult;
  organization: OfficialPublisherOrg;
  gate: CurrentGate;
  disabled: boolean;
  onConverted: (post: PublishResult) => void;
};

function gateSentence(gate: CurrentGate): string {
  if (gate === null) return '';
  if (gate === undefined) return ' Any passphrase or domain limit is removed.';
  return gate === 'passphrase' ? ' Its passphrase is removed.' : ' Its domain limit is removed.';
}

function convertErrorMessage(error: unknown, organizationName: string): string {
  if (!isAxiosError<{ error?: string }>(error)) {
    return "Couldn't make this official. Your page hasn't changed.";
  }
  // Without an answer the change may still have landed, so do not claim either way.
  if (!error.response) return "Couldn't confirm the change. Close this and open sharing again to check.";
  if (isNotOrgPublisherError(error)) return `You can no longer publish as ${organizationName}. Ask the team owner.`;
  const { status, data } = error.response;
  if (status < 500 && data?.error) return data.error;
  return "Couldn't make this official. Your page hasn't changed.";
}

/** The share dialog's offer to turn the viewer's own page into the organization's official post. */
export const MakeOfficialPost: FC<MakeOfficialPostProps> = props => {
  const { organization, disabled } = props;
  const [open, setOpen] = useState(false);
  return (
    <Box
      sx={{
        display: 'flex',
        flexWrap: 'wrap',
        alignItems: 'center',
        gap: 1.5,
        mt: 2,
        pt: 2,
        borderTop: '1px solid',
        borderColor: 'divider',
      }}
      data-testid="make-official-row"
    >
      <VerifiedOutlinedIcon fontSize="small" />
      <Box sx={{ flex: '1 1 14rem', minWidth: 0 }}>
        <Typography level="title-sm">{`Make this an official ${organization.name} post`}</Typography>
        <Typography level="body-xs" textColor="text.tertiary">
          {organization.slug
            ? `Move it to the ${organization.name} feed. The old link keeps working.`
            : `Move it to ${organization.name}. The old link keeps working.`}
        </Typography>
      </Box>
      <Button
        size="sm"
        variant="outlined"
        color="neutral"
        disabled={disabled}
        onClick={() => setOpen(true)}
        data-testid="make-official-open-btn"
      >
        Make official...
      </Button>
      {open && <MakeOfficialDialog {...props} onClose={() => setOpen(false)} />}
    </Box>
  );
};

const MakeOfficialDialog: FC<MakeOfficialPostProps & { onClose: () => void }> = ({
  page,
  organization,
  gate,
  onConverted,
  onClose,
}) => {
  const titleId = useId();
  // A shared reply or file is addressed by its id, so its link never changes.
  const hasAddress = page.url === toArtifactSharePath(page.tier, page.scopeId, page.slug);
  const [slug, setSlug] = useState(page.slug);
  const [takenSlug, setTakenSlug] = useState<string | null>(null);
  // A Team page is already at the organization's address, unless it is given a new one.
  const linkChanges = hasAddress && !(page.tier === 'organization' && slug.trim() === page.slug);
  const [failure, setFailure] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const address = SlugSchema.safeParse(slug.trim());
  const taken = hasAddress && takenSlug !== null && takenSlug === slug.trim();
  const addressError = taken
    ? `${organization.name} already has a post at this address. Choose another.`
    : hasAddress && !address.success
      ? 'Use lowercase letters, numbers and hyphens.'
      : null;

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    // React bubbles a portal's events to the dialog behind this one.
    event.stopPropagation();
    if (busy || addressError) return;
    setBusy(true);
    setFailure(null);
    try {
      const post = await convertToOfficialPost(page.publicId, {
        organizationId: organization.id,
        ...(hasAddress ? { slug: slug.trim() } : {}),
      });
      toast.success(`Published as ${organization.name}`);
      onConverted(post);
      onClose();
    } catch (error) {
      if (isAxiosError<{ code?: string }>(error) && error.response?.data?.code === ADDRESS_TAKEN) {
        setTakenSlug(slug.trim());
      } else {
        setFailure(convertErrorMessage(error, organization.name));
      }
      setBusy(false);
    }
  };

  return (
    <Modal open onClose={() => !busy && onClose()}>
      <ModalDialog
        aria-labelledby={titleId}
        sx={{ maxWidth: 640, width: '100%', maxHeight: '90vh', overflow: 'auto' }}
        data-testid="make-official-dialog"
      >
        <Typography id={titleId} level="title-lg">
          {`Make this an official ${organization.name} post?`}
        </Typography>
        <form onSubmit={event => void submit(event)}>
          <List marker="disc" size="sm" sx={{ '--List-padding': '0px', mb: 2 }} data-testid="make-official-effects">
            <ListItem>
              <span>
                It becomes <strong>public</strong>.{gateSentence(gate)}
              </span>
            </ListItem>
            <ListItem>
              <span>
                It <strong>{`belongs to ${organization.name}`}</strong>. You stay credited as the author.
              </span>
            </ListItem>
            {linkChanges && (
              <ListItem>
                <span>
                  Its link changes. <strong>The old link redirects</strong> to the new one.
                </span>
              </ListItem>
            )}
            <ListItem>Views, comments and version history stay.</ListItem>
          </List>
          {hasAddress && (
            <FormControl error={!!addressError} sx={{ mb: 2 }}>
              <FormLabel>Address</FormLabel>
              <Input
                value={slug}
                disabled={busy}
                onChange={event => setSlug(event.target.value)}
                startDecorator={
                  <Typography level="body-sm" textColor="text.tertiary">
                    /p/o/&hellip;/
                  </Typography>
                }
                slotProps={{
                  input: { 'data-testid': 'make-official-address', autoComplete: 'off', spellCheck: false },
                }}
              />
              {addressError && (
                <FormHelperText
                  role="alert"
                  data-testid="make-official-address-error"
                  sx={{ color: 'danger.plainColor' }}
                >
                  {addressError}
                </FormHelperText>
              )}
            </FormControl>
          )}
          <Box sx={{ display: 'flex', gap: 1.25, p: 1.5, borderRadius: 'md', bgcolor: 'background.level1' }}>
            <LockOutlinedIcon fontSize="small" />
            <Typography level="body-sm">
              <strong>You can&apos;t undo this.</strong> An official post can be unpublished, but not turned back into a
              personal page.
            </Typography>
          </Box>
          {failure && (
            <Alert color="danger" role="alert" sx={{ mt: 2 }} data-testid="make-official-error">
              {failure}
            </Alert>
          )}
          <DialogActions>
            <Button type="submit" loading={busy} disabled={!!addressError} data-testid="make-official-confirm-btn">
              Make official
            </Button>
            <Button
              variant="outlined"
              color="neutral"
              disabled={busy}
              onClick={onClose}
              data-testid="make-official-cancel-btn"
            >
              Cancel
            </Button>
          </DialogActions>
        </form>
      </ModalDialog>
    </Modal>
  );
};
