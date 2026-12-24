import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import Alert from '@mui/joy/Alert';
import Box from '@mui/joy/Box';
import Button from '@mui/joy/Button';
import DialogActions from '@mui/joy/DialogActions';
import DialogContent from '@mui/joy/DialogContent';
import DialogTitle from '@mui/joy/DialogTitle';
import IconButton from '@mui/joy/IconButton';
import Input from '@mui/joy/Input';
import Link from '@mui/joy/Link';
import Modal from '@mui/joy/Modal';
import ModalDialog from '@mui/joy/ModalDialog';
import Tooltip from '@mui/joy/Tooltip';
import Typography from '@mui/joy/Typography';
import { EXTERNAL_SHARING_BLOCKED, PUBLIC_SHARING_BLOCKED, type OrganizationSharingPolicy } from '@bike4mind/common';
import type { ChatSessionSummary } from '@shared/chat';
import { chatShareKind, parseShareRecipients, type ChatShareFailure } from '@shared/chatShare';
import { CheckIcon, CopyIcon, ExternalLinkIcon, WarningIcon } from './icons';
import { useOnline } from './useOnline';

/** How long the Copy button shows its check after a copy, in ms. */
const COPIED_MS = 2000;

const LINK_NETWORK_ERROR = 'Could not create a link. Check your connection and try again.';
const INVITE_NETWORK_ERROR = 'Could not send the invites. Check your connection and try again.';
const TURN_OFF_NETWORK_ERROR = 'Could not turn off links. Check your connection and try again.';
const OFFLINE = "You're offline. Sharing needs a connection to Bike4Mind.";

type Notice = { tone: 'success' | 'danger'; text: string };

/** A rejected IPC call (main threw) reads as a failure, so no request can leave the dialog stuck busy. */
async function settle<T extends { ok: boolean }>(call: Promise<T>): Promise<T | ChatShareFailure> {
  try {
    return await call;
  } catch (error: unknown) {
    return { ok: false, error: error instanceof Error ? error.message : 'Something went wrong.', network: false };
  }
}

const failureText = (failure: ChatShareFailure, networkCopy: string) => (failure.network ? networkCopy : failure.error);

/** The policy note under the invite field, or null when external sharing is allowed. */
export function externalSharingNote(policy: OrganizationSharingPolicy | null): string | null {
  if (!policy || policy.allowExternalSharing) return null;
  if (policy.allowedDomains.length === 0) return 'Only organization members can receive this share.';
  return `Only organization members and recipients at ${policy.allowedDomains.join(', ')} can receive this share.`;
}

export const invitedText = (count: number) => (count === 1 ? 'Invited 1 person.' : `Invited ${count} people.`);

function NoticeAlert({ notice, testId }: { notice: Notice | null; testId: string }) {
  if (!notice) return null;
  return (
    <Alert
      size="sm"
      variant="soft"
      color={notice.tone}
      role={notice.tone === 'danger' ? 'alert' : 'status'}
      sx={{ mt: 1, overflowWrap: 'anywhere' }}
      data-testid={testId}
    >
      {notice.text}
    </Alert>
  );
}

function SectionLabel({ children }: { children: ReactNode }) {
  return (
    <Typography level="title-sm" sx={{ mt: 1.75, mb: 0.5 }}>
      {children}
    </Typography>
  );
}

type ShareSession = Pick<ChatSessionSummary, 'id' | 'title' | 'importOrigin'>;

export type ShareChatDialogProps = {
  session: ShareSession;
  onClose: () => void;
  /** Hands a chat on this computer to the row's Export view. Absent hides "Export...". */
  onExport?: () => void;
  /** Present only while web sync is off: opens Settings at the web section. */
  onTurnOnWebSync?: () => void;
};

/**
 * Shares a Desktop chat that lives on Bike4Mind web, by link or with named people, through main's
 * signed-in client (window.b4m.chatShare). A copy of a web chat offers its web original first, and a
 * chat on this computer explains why it cannot be shared and offers Export instead.
 */
export function ShareChatDialog({ session, onClose, onExport, onTurnOnWebSync }: ShareChatDialogProps) {
  const titleId = useId();
  const kind = chatShareKind(session.importOrigin);
  const [view, setView] = useState<'share' | 'copy' | 'local'>(kind === 'web' ? 'share' : kind);
  const [busy, setBusy] = useState(false);
  const dialog = useRef<HTMLDivElement>(null);
  // A frame late: opened from a row menu, the closing menu hands focus back to its button after
  // the dialog mounts, so autoFocus would lose and focus would sit on the dialog itself.
  useEffect(() => {
    const frame = requestAnimationFrame(() =>
      dialog.current?.querySelector<HTMLElement>('[data-share-autofocus]:not(:disabled)')?.focus()
    );
    return () => cancelAnimationFrame(frame);
  }, [view]);
  const title = `Share "${session.title}"`;

  return (
    <Modal open onClose={busy ? undefined : onClose}>
      <ModalDialog
        ref={dialog}
        aria-labelledby={titleId}
        data-testid="share-chat-dialog"
        data-share-view={view}
        sx={{ width: 'min(480px, 90vw)', bgcolor: 'background.surface' }}
      >
        <DialogTitle id={titleId}>{title}</DialogTitle>
        {view === 'share' ? (
          <SharePanel sessionId={session.id} onClose={onClose} onBusyChange={setBusy} />
        ) : view === 'copy' ? (
          <>
            <DialogContent>
              This chat is a copy of a web chat, kept on this computer. You can share the web original, but it does not
              include the messages added here since the copy was made.
            </DialogContent>
            <DialogActions>
              <Button data-share-autofocus onClick={() => setView('share')} data-testid="share-chat-original-btn">
                Share the web original
              </Button>
              <Button variant="plain" color="neutral" onClick={onClose} data-testid="share-chat-cancel-btn">
                Cancel
              </Button>
            </DialogActions>
          </>
        ) : (
          <>
            <DialogContent>
              <Typography level="body-md">
                This chat is on this computer only, so there is nothing on Bike4Mind to share. Web chats can be shared
                by link or with people.
              </Typography>
              <Typography level="body-md" sx={{ mt: 1 }}>
                To send a copy of this one, export it.
              </Typography>
              {onTurnOnWebSync && (
                <Typography level="body-sm" textColor="text.tertiary" sx={{ mt: 1 }}>
                  With web sync on, new chats are saved on Bike4Mind and can be shared.
                </Typography>
              )}
            </DialogContent>
            {/* DialogActions lays its buttons out right to left, so the primary comes first in the DOM. */}
            <DialogActions>
              {onExport && (
                <Button
                  data-share-autofocus
                  onClick={() => {
                    onClose();
                    onExport();
                  }}
                  data-testid="share-chat-export-btn"
                >
                  Export...
                </Button>
              )}
              {onTurnOnWebSync && (
                <Button
                  variant="outlined"
                  color="neutral"
                  onClick={() => {
                    onClose();
                    onTurnOnWebSync();
                  }}
                  data-testid="share-chat-web-sync-btn"
                >
                  Turn on web sync
                </Button>
              )}
              <Button variant="plain" color="neutral" onClick={onClose} data-testid="share-chat-close-btn">
                Close
              </Button>
            </DialogActions>
          </>
        )}
      </ModalDialog>
    </Modal>
  );
}

type LinkState = { status: 'idle' } | { status: 'loading' } | { status: 'created'; link: string };

function SharePanel({
  sessionId,
  onClose,
  onBusyChange,
}: {
  sessionId: string;
  onClose: () => void;
  onBusyChange: (busy: boolean) => void;
}) {
  const online = useOnline();
  const [isOwner, setIsOwner] = useState(false);
  const [policy, setPolicy] = useState<OrganizationSharingPolicy | null>(null);
  const [link, setLink] = useState<LinkState>({ status: 'idle' });
  const [linkNotice, setLinkNotice] = useState<Notice | null>(null);
  const [recipients, setRecipients] = useState('');
  const [inviting, setInviting] = useState(false);
  const [inviteNotice, setInviteNotice] = useState<Notice | null>(null);
  const [confirmingTurnOff, setConfirmingTurnOff] = useState(false);
  const [turningOff, setTurningOff] = useState(false);
  const [copied, setCopied] = useState(false);
  const copyButton = useRef<HTMLButtonElement>(null);

  // Create link and Turn off links run one at a time, so a late link never lands beside "no longer work".
  const linkRequestPending = link.status === 'loading' || turningOff;
  const busy = linkRequestPending || inviting;
  useEffect(() => onBusyChange(busy), [busy, onBusyChange]);

  // A hint only: nothing waits on it, and the server enforces both rules on every write.
  useEffect(() => {
    let active = true;
    void settle(window.b4m.chatShare.getInfo(sessionId)).then(info => {
      if (!active || !info.ok) return;
      setIsOwner(info.isOwner);
      setPolicy(info.policy);
    });
    return () => {
      active = false;
    };
  }, [sessionId]);

  useEffect(() => {
    if (link.status === 'created') copyButton.current?.focus();
  }, [link.status]);

  useEffect(() => {
    if (!copied) return undefined;
    const timer = window.setTimeout(() => setCopied(false), COPIED_MS);
    return () => window.clearTimeout(timer);
  }, [copied]);

  // As on web: a link names nobody, so the server refuses one whenever external sharing is off too.
  const linksBlockedReason = !policy
    ? null
    : !policy.allowPublicLinks
      ? PUBLIC_SHARING_BLOCKED
      : !policy.allowExternalSharing
        ? EXTERNAL_SHARING_BLOCKED
        : null;
  const linksBlocked = linksBlockedReason !== null;
  const externalNote = externalSharingNote(policy);

  const createLink = async () => {
    if (linkRequestPending) return;
    setLink({ status: 'loading' });
    setLinkNotice(null);
    const result = await settle(window.b4m.chatShare.createLink(sessionId));
    if (result.ok) {
      setLink({ status: 'created', link: result.link });
      return;
    }
    setLink({ status: 'idle' });
    setLinkNotice({ tone: 'danger', text: failureText(result, LINK_NETWORK_ERROR) });
  };

  const invite = async () => {
    const names = parseShareRecipients(recipients);
    if (names.length === 0 || inviting) return;
    setInviting(true);
    setInviteNotice(null);
    const result = await settle(window.b4m.chatShare.invite({ sessionId, recipients: names }));
    setInviting(false);
    if (result.ok) {
      setRecipients('');
      setInviteNotice({ tone: 'success', text: invitedText(result.invited) });
      return;
    }
    setInviteNotice({ tone: 'danger', text: failureText(result, INVITE_NETWORK_ERROR) });
  };

  const turnOffLinks = async () => {
    if (linkRequestPending) return;
    setTurningOff(true);
    setLinkNotice(null);
    const result = await settle(window.b4m.chatShare.turnOffLinks(sessionId));
    setTurningOff(false);
    setConfirmingTurnOff(false);
    if (!result.ok) {
      setLinkNotice({ tone: 'danger', text: failureText(result, TURN_OFF_NETWORK_ERROR) });
      return;
    }
    setLink({ status: 'idle' });
    setLinkNotice({
      tone: 'success',
      text:
        result.outcome === 'off'
          ? 'Links to this chat no longer work.'
          : 'There are no links to this chat to turn off.',
    });
  };

  const copyLink = async (value: string) => {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
    } catch {
      setLinkNotice({ tone: 'danger', text: 'Could not copy the link to the clipboard.' });
    }
  };

  return (
    <>
      <DialogContent sx={{ overflow: 'visible' }}>
        {!online && (
          <Alert size="sm" variant="soft" color="danger" role="alert" data-testid="share-chat-offline">
            {OFFLINE}
          </Alert>
        )}
        <SectionLabel>Link</SectionLabel>
        {linksBlocked ? (
          <Alert
            size="sm"
            variant="soft"
            color="warning"
            startDecorator={<WarningIcon />}
            sx={{ mb: 1 }}
            data-testid="share-chat-links-blocked"
          >
            {linksBlockedReason}
          </Alert>
        ) : (
          online && (
            <Typography level="body-sm" sx={{ mb: 1 }}>
              Anyone with the link can open this chat after signing in to Bike4Mind, along with the attached files
              you&apos;re allowed to share.{' '}
              {isOwner ? 'Links keep working until you turn them off.' : "Links don't expire."}
            </Typography>
          )
        )}
        {link.status === 'created' ? (
          <Box sx={{ display: 'flex', alignItems: 'flex-start', gap: 1 }}>
            <Box
              data-testid="share-chat-link"
              sx={{
                flex: 1,
                minWidth: 0,
                px: 1.25,
                py: 0.75,
                border: '1px solid',
                borderColor: 'divider',
                borderRadius: 'sm',
                fontSize: 'sm',
                overflowWrap: 'anywhere',
                userSelect: 'text',
              }}
            >
              {link.link}
            </Box>
            <Tooltip title={copied ? 'Copied' : 'Copy link'} size="sm" variant="soft" open={copied || undefined}>
              <IconButton
                ref={copyButton}
                size="sm"
                variant="outlined"
                color="neutral"
                aria-label="Copy link"
                onClick={() => void copyLink(link.link)}
                data-testid="share-chat-copy-btn"
              >
                {copied ? <CheckIcon /> : <CopyIcon />}
              </IconButton>
            </Tooltip>
          </Box>
        ) : (
          <Box>
            <Button
              data-share-autofocus
              size="sm"
              loading={link.status === 'loading'}
              disabled={linksBlocked || !online || turningOff}
              onClick={() => void createLink()}
              data-testid="share-chat-create-link-btn"
            >
              Create link
            </Button>
          </Box>
        )}
        {/* Owner only, as on web: the server's cancel route serves the notebook's owner alone. Shown on every
            open, and under a policy that blocks new links, since links made earlier keep working. */}
        {isOwner && (
          <Box sx={{ mt: 0.75 }}>
            <Button
              size="sm"
              variant="plain"
              color="danger"
              onClick={() => setConfirmingTurnOff(true)}
              disabled={linkRequestPending || !online}
              data-testid="share-chat-turn-off-btn"
            >
              Turn off links
            </Button>
          </Box>
        )}
        <NoticeAlert notice={linkNotice} testId="share-chat-link-notice" />

        <SectionLabel>Invite people</SectionLabel>
        <Box sx={{ display: 'flex', gap: 1 }}>
          <Input
            size="sm"
            sx={{ flex: 1, minWidth: 0 }}
            value={recipients}
            placeholder="Email or username, separated by commas"
            onChange={event => {
              setRecipients(event.target.value);
              if (event.target.value.trim() === '') setInviteNotice(null);
            }}
            onKeyDown={event => {
              if (event.key === 'Enter') {
                event.preventDefault();
                if (online) void invite();
              }
            }}
            slotProps={{ input: { 'aria-label': 'Invite people', 'data-testid': 'share-chat-invite-input' } }}
          />
          <Button
            size="sm"
            variant="outlined"
            color="neutral"
            loading={inviting}
            disabled={!online || parseShareRecipients(recipients).length === 0}
            onClick={() => void invite()}
            data-testid="share-chat-invite-btn"
          >
            Invite
          </Button>
        </Box>
        {online && (
          <Typography level="body-xs" textColor="text.tertiary" sx={{ mt: 0.75 }} data-testid="share-chat-invite-note">
            {externalNote ?? 'Each person gets an email with the link.'}
          </Typography>
        )}
        <NoticeAlert notice={inviteNotice} testId="share-chat-invite-notice" />
      </DialogContent>
      {/* A plain row, not DialogActions (which reverses its children), so the tab order runs left to right. */}
      <Box
        sx={{ display: 'flex', alignItems: 'center', gap: 1, pt: 1.5, borderTop: '1px solid', borderColor: 'divider' }}
      >
        {online && (
          <Link
            component="button"
            level="body-sm"
            endDecorator={<ExternalLinkIcon />}
            onClick={() => void window.b4m.chatShare.openOnWeb(sessionId)}
            data-testid="share-chat-manage-on-web"
          >
            Manage access on web
          </Link>
        )}
        <Box sx={{ flex: 1 }} />
        <Button variant="plain" color="neutral" onClick={onClose} disabled={busy} data-testid="share-chat-done-btn">
          Done
        </Button>
      </Box>
      <TurnOffLinksConfirm
        open={confirmingTurnOff}
        busy={turningOff}
        onCancel={() => setConfirmingTurnOff(false)}
        onConfirm={() => void turnOffLinks()}
      />
    </>
  );
}

function TurnOffLinksConfirm({
  open,
  busy,
  onCancel,
  onConfirm,
}: {
  open: boolean;
  busy: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const titleId = useId();
  return (
    <Modal open={open} onClose={busy ? undefined : onCancel}>
      <ModalDialog
        role="alertdialog"
        aria-labelledby={titleId}
        sx={{ width: 'min(420px, 90vw)' }}
        data-testid="share-chat-turn-off-confirm"
      >
        <DialogTitle id={titleId}>Turn off share links</DialogTitle>
        <DialogContent>
          Every link to this chat stops working, along with invites that haven&apos;t been accepted yet. People who
          already opened a link keep access; remove them on the web.
        </DialogContent>
        <DialogActions>
          <Button
            color="danger"
            variant="solid"
            loading={busy}
            onClick={onConfirm}
            data-testid="share-chat-turn-off-confirm-btn"
          >
            Turn off links
          </Button>
          <Button variant="plain" color="neutral" disabled={busy} onClick={onCancel}>
            Cancel
          </Button>
        </DialogActions>
      </ModalDialog>
    </Modal>
  );
}
