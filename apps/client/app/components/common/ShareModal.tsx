import { useBatchShare, useCancelInvite, useShareDocument } from '@client/app/hooks/data/invites';
import { userQueryKey, useSetSessionMemberPermissions, useUserRevokeSharing } from '@client/app/hooks/data/user';
import { useQueryClient } from '@tanstack/react-query';
import { useCopyToClipboard } from '@client/app/hooks/useCopyToClipboard';
import { useConfirmation } from '@client/app/hooks/useConfirmation';
import { useUser } from '@client/app/contexts/UserContext';
import {
  MAX_EMAIL_MESSAGE_LENGTH,
  MAX_EMAIL_RECIPIENTS,
  MAX_EMAIL_RECIPIENTS_ERROR,
  MAX_INVITE_MESSAGE_LENGTH,
  MAX_INVITE_RECIPIENTS,
  MAX_INVITE_RECIPIENTS_ERROR,
} from '@client/types/api';

import {
  InviteType,
  IUserShare,
  MAX_BULK_ITEMS,
  Permission,
  IFabFileDocument,
  ISessionDocument,
  type OrganizationSharingPolicy,
  PUBLIC_SHARING_BLOCKED,
  EXTERNAL_SHARING_BLOCKED,
} from '@bike4mind/common';
import {
  Autocomplete,
  Box,
  Button,
  Chip,
  ChipDelete,
  CircularProgress,
  Divider,
  FormControl,
  FormHelperText,
  FormLabel,
  IconButton,
  Modal,
  ModalClose,
  Option,
  Select,
  Sheet,
  Tab,
  TabList,
  Tabs,
  Textarea,
  Theme,
  Tooltip,
  Typography,
} from '@mui/joy';
import ContentCopyIcon from '@mui/icons-material/ContentCopy';
import GroupIcon from '@mui/icons-material/Group';
import ShareIcon from '@mui/icons-material/Share';
import EmailIcon from '@mui/icons-material/Email';

import NotebookSpaceShares from './NotebookSpaceShares';
import UsernameText, { getUserDisplayLabel, type UserIdentityFields } from './UsernameText';
import { FormEvent, useEffect, useId, useRef, useState } from 'react';
import cloneDeep from 'lodash/cloneDeep';
import { toast } from 'sonner';
import { brandAlpha } from '../../utils/themes/colors';
import { api } from '@client/app/contexts/ApiContext';
import { getSessionByIdFromServer } from '@client/app/utils/sessionsAPICalls';
import { getErrorMessage } from '@client/app/utils/error';
import { isAxiosError } from 'axios';

// Helper to show bulk operation feedback with success/partial/failure states
const showBulkFeedback = (
  successCount: number,
  failedItems: string[],
  itemType: string,
  action: string
): 'success' | 'partial' | 'failure' => {
  const plural = successCount > 1 ? 's' : '';

  if (failedItems.length === 0) {
    toast.success(`Successfully ${action} ${successCount} ${itemType}${plural}`);
    return 'success';
  } else if (successCount > 0) {
    const failedPreview = failedItems.slice(0, 3).join(', ') + (failedItems.length > 3 ? '...' : '');
    toast.warning(
      `${action.charAt(0).toUpperCase() + action.slice(1)} ${successCount} ${itemType}${plural}, but ${failedItems.length} failed: ${failedPreview}`
    );
    return 'partial';
  } else {
    toast.error(`Failed to ${action.replace(/ed$/, '')} any ${itemType}s`);
    return 'failure';
  }
};

const isRateLimitError = (error: unknown) => isAxiosError(error) && error.response?.status === 429;

// A rate-limited bulk share stops at the first refusal: every later item would be refused too.
const showRateLimitedBulkFeedback = (
  message: string,
  successCount: number,
  totalCount: number,
  itemType: string,
  unsharedItems: string[],
  done = 'Shared',
  notDone = 'Not shared'
): 'partial' | 'failure' => {
  // Name what is left: re-sharing the whole selection would charge the already-shared items again.
  const unsharedPreview = unsharedItems.slice(0, 3).join(', ') + (unsharedItems.length > 3 ? '...' : '');
  toast.error(`${message} ${done} ${successCount} of ${totalCount} ${itemType}s. ${notDone}: ${unsharedPreview}`);
  return successCount > 0 ? 'partial' : 'failure';
};

// The server now resolves recipients case-insensitively (UserModel.findAllByEmailsOrUsernames),
// so a case-varied self-share (e.g. "Me@Test.com") must be caught here too, or it silently
// creates a real self-invite instead of erroring. Shared by both the Autocomplete's onChange
// filter and the submit-time backstop check below so they cannot drift out of sync again.
const isSelfShareRecipient = (
  recipient: string,
  currentUser: { id: string; email?: string | null; username?: string | null } | null
): boolean => {
  if (!currentUser) return false;
  const lower = recipient.toLowerCase();
  return (
    lower === currentUser.email?.toLowerCase() ||
    lower === currentUser.username?.toLowerCase() ||
    lower === currentUser.id.toLowerCase()
  );
};

interface IProps {
  // Single item props
  id?: string;
  name?: string;
  type: InviteType;
  open: boolean;
  users?: IUserShare[];
  /** The document owner's id; only the owner may turn share links off (sharingService/cancel.ts). */
  ownerId?: string;
  onClose: () => void;

  // Bulk sharing props
  files?: IFabFileDocument[];
  sessions?: ISessionDocument[];
}

const ShareDocumentModal = ({ id, onClose, type, open, name, users, ownerId, files, sessions }: IProps) => {
  const [recipients, setRecipients] = useState<{ value: string[]; error?: string | null }>({ value: [] });
  const [currentInputValue, setCurrentInputValue] = useState<string>('');
  const [loading, setLoading] = useState<boolean>(false);
  const titleId = useId();
  const [tabIndex, setTabIndex] = useState(1);
  const [sharingPolicy, setSharingPolicy] = useState<OrganizationSharingPolicy | null>(null);
  useEffect(() => {
    if (!open || !id || (type !== InviteType.Session && type !== InviteType.Project)) return;
    let active = true;
    const resource = type === InviteType.Session ? 'sessions' : 'projects';
    api
      .get<{ policy: OrganizationSharingPolicy | null }>(`/api/${resource}/${id}/sharingPolicy`)
      .then(response => {
        if (active) setSharingPolicy(response.data?.policy ?? null);
      })
      .catch(() => {
        /* Server enforcement remains authoritative if the hint cannot load. */
      });
    return () => {
      active = false;
      setSharingPolicy(null);
    };
  }, [open, id, type]);
  const linkBlockedReason =
    sharingPolicy &&
    (!sharingPolicy.allowPublicLinks
      ? PUBLIC_SHARING_BLOCKED
      : !sharingPolicy.allowExternalSharing
        ? EXTERNAL_SHARING_BLOCKED
        : null);
  const [generatedLink, setGeneratedLink] = useState('');
  const [completedShares, setCompletedShares] = useState<number>(0);
  const [sharedUsers, setSharedUsers] = useState<IUserShare[]>(users || []);
  const sharedUsersVersion = useRef(0);
  const [emailMessage, setEmailMessage] = useState<string>('');
  const { copied, handleCopyToClipboard } = useCopyToClipboard();
  const { currentUser } = useUser();
  const confirm = useConfirmation();
  const queryClient = useQueryClient();

  // Determine if this is bulk sharing
  const isBulkSharingFiles = Boolean(files && files.length > 0);
  const isBulkSharingSessions = Boolean(sessions && sessions.length > 0);
  const isBulkSharing = isBulkSharingFiles || isBulkSharingSessions;

  const itemCount = isBulkSharingFiles ? files!.length : isBulkSharingSessions ? sessions!.length : 1;
  const itemType = isBulkSharingFiles
    ? 'file'
    : isBulkSharingSessions
      ? 'notebook'
      : type === InviteType.Session
        ? 'notebook'
        : 'item';
  const displayName = isBulkSharing ? `${itemCount} ${itemType}${itemCount > 1 ? 's' : ''}` : name || itemType;

  // Link sharing can only be switched off per document, and the cancel route covers notebooks and
  // files for their owner only (sharingService/cancel.ts), so bulk shares and sharees who hold
  // `share` get no off switch here.
  const canTurnOffLinks =
    !isBulkSharing &&
    !!id &&
    !!ownerId &&
    ownerId === currentUser?.id &&
    (type === InviteType.Session || type === InviteType.FabFile);
  // Shared by the notebook and file notes below so the two cannot drift apart.
  const linkExpiryNote = canTurnOffLinks ? 'Links keep working until you turn them off.' : "Links don't expire.";
  const [revokedLink, setRevokedLink] = useState('');
  // The owner sets each member of a notebook to view or edit; a link join starts at view.
  const canSetMemberRole = !isBulkSharing && !!id && type === InviteType.Session && ownerId === currentUser?.id;
  const setMemberPermissions = useSetSessionMemberPermissions();
  const revokeUserSharing = useUserRevokeSharing({
    onSuccess: () => toast.success("Successfully revoked user's sharing permission"),
    onError: () => toast.error('Failed to revoke user sharing permission'),
  });
  const memberMutationPending = setMemberPermissions.isPending || revokeUserSharing.isPending;
  // The users prop comes from the cached notebook list, which misses anyone who joined by link
  // since it loaded; re-read the members so the owner can see and set them.
  useEffect(() => {
    const version = ++sharedUsersVersion.current;
    // A response belongs to this resource and this open lifetime, even for non-owner sharing.
    const invalidate = () => {
      sharedUsersVersion.current++;
    };
    if (!open || !canSetMemberRole) return invalidate;
    let active = true;
    getSessionByIdFromServer(id!)
      .then(session => {
        if (active && sharedUsersVersion.current === version) setSharedUsers(session.users ?? []);
      })
      .catch(() => {
        /* Keep the list the notebook arrived with. */
      });
    return () => {
      active = false;
      invalidate();
    };
  }, [open, canSetMemberRole, id, type]);
  const handleMemberRoleChange = (member: IUserShare, canEdit: boolean) => {
    if (!canSetMemberRole || memberMutationPending) return;
    // The open-time read predates this write and must never replace its result.
    const version = ++sharedUsersVersion.current;
    const held = member.permissions ?? [];
    const permissions = canEdit
      ? [...new Set([...held, Permission.update])]
      : held.filter(permission => permission !== Permission.update);
    setMemberPermissions.mutate(
      { sessionId: id!, userId: String(member.userId), permissions },
      {
        onSuccess: session => {
          if (sharedUsersVersion.current === version) setSharedUsers(session.users ?? []);
        },
        onError: error => toast.error(getErrorMessage(error)),
      }
    );
  };
  const cancelInvites = useCancelInvite({
    onSuccess: () => {
      setRevokedLink(generatedLink);
      setGeneratedLink('');
      toast.success(`Links to this ${itemType} no longer work`);
    },
    onError: error => {
      // The owner check passed client-side, so a 404 here means the document has no invites yet.
      if ((error as { response?: { status?: number } })?.response?.status === 404) {
        toast.info(`There are no links to this ${itemType} to turn off`);
        return;
      }
      toast.error(getErrorMessage(error));
    },
  });

  const handleTurnOffLinks = () => {
    confirm({
      title: 'Turn off share links',
      description:
        `Every link to this ${itemType} stops working, along with invites that haven't been accepted yet. ` +
        'People who already opened a link keep access; remove them under By Users.',
      onOk: () => cancelInvites.mutate({ id: id!, type: type as InviteType.Session | InviteType.FabFile }),
      onCancel: () => {},
    });
  };

  // Keep this in-case we revisit permission updating on sharing
  const [permissions] = useState<{ value: Permission[]; error?: string | null }>({
    value: [Permission.read, Permission.share],
    error: null,
  });

  const shareDocument = useShareDocument({
    onSuccess: () => {
      // Don't close the modal here; handleShareSubmit closes it after the toast is visible.
      // Link generation happens in the useEffect below. Bulk shares go through shareInBatches instead.
    },
    onError: error => {
      toast.error(getErrorMessage(error));
    },
    onSettled: () => {
      setLoading(false);
    },
  });

  const batchShare = useBatchShare();

  // One request per MAX_BULK_ITEMS chunk; the server stops at a send-budget refusal, and so does this.
  const shareInBatches = async (recipientValue: string[], description: string | null) => {
    const items: Array<IFabFileDocument | ISessionDocument> = isBulkSharingFiles ? files! : sessions!;
    const nameOf = (item: IFabFileDocument | ISessionDocument) =>
      isBulkSharingFiles ? (item as IFabFileDocument).fileName : (item as ISessionDocument).name || 'Untitled';
    const links: string[] = [];
    const failedItems: string[] = [];
    let okCount = 0;
    let rateLimitMessage: string | null = null;

    for (let start = 0; start < items.length; start += MAX_BULK_ITEMS) {
      const chunk = items.slice(start, start + MAX_BULK_ITEMS);
      if (rateLimitMessage) {
        failedItems.push(...chunk.map(nameOf));
        continue;
      }
      try {
        const data = await batchShare.mutateAsync({
          type: isBulkSharingFiles ? InviteType.FabFile : InviteType.Session,
          ids: chunk.map(item => item.id),
          recipients: recipientValue,
          description: description ?? undefined,
          permissions: permissions.value,
        });
        const byId = new Map(data.results.map(r => [r.id, r]));
        for (const item of chunk) {
          const r = byId.get(item.id);
          if (r?.ok) {
            okCount++;
            if (r.link) links.push(r.link);
          } else {
            failedItems.push(nameOf(item));
          }
        }
        if (data.rateLimitMessage) rateLimitMessage = data.rateLimitMessage;
      } catch (error) {
        if (isRateLimitError(error)) rateLimitMessage = getErrorMessage(error);
        else console.error('Failed to share a batch:', error);
        failedItems.push(...chunk.map(nameOf));
      }
      setCompletedShares(Math.min(start + chunk.length, items.length));
    }

    return { links, okCount, failedItems, rateLimitMessage, total: items.length };
  };

  const handleShareSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (tabIndex === 1 && linkBlockedReason) return;
    setLoading(true);
    setCompletedShares(0);

    const description: string | null =
      (e.target as HTMLFormElement)?.description?.value ||
      (isBulkSharing ? `Shared ${itemCount} ${itemType}${itemCount > 1 ? 's' : ''} with you` : null);

    let recipientValue = cloneDeep(recipients.value);
    let isInvalid = false;

    if (tabIndex === 0 || tabIndex === 2) {
      // Tab 0 = By Users, Tab 2 = Email
      // Include the current input value if it's not empty
      if (currentInputValue && currentInputValue.trim() !== '') {
        recipientValue = [...recipientValue, currentInputValue.trim()];
      }

      if (recipientValue.length === 0) {
        const message = 'Recipients is required';
        setRecipients({ ...recipients, error: message });
        toast.error(message);
        isInvalid = true;
      } else if (tabIndex === 0 && recipientValue.some(recipient => isSelfShareRecipient(recipient, currentUser))) {
        // Prevent self-sharing and show error message (only for "By Users" tab)
        const message = 'You cannot share files to yourself';
        setRecipients({ ...recipients, error: message });
        toast.error(message);
        isInvalid = true;
      } else if (tabIndex === 0 && recipientValue.length > MAX_INVITE_RECIPIENTS) {
        const message = MAX_INVITE_RECIPIENTS_ERROR;
        setRecipients({ ...recipients, error: message });
        toast.error(message);
        isInvalid = true;
      } else if (tabIndex === 2 && recipientValue.length > MAX_EMAIL_RECIPIENTS) {
        const message = MAX_EMAIL_RECIPIENTS_ERROR;
        setRecipients({ ...recipients, error: message });
        toast.error(message);
        isInvalid = true;
      } else {
        setRecipients({ ...recipients, error: null });
      }
    } else {
      // Empty recipients in case of link sharing (tab 1)
      recipientValue = [];
    }

    if (isInvalid) {
      setLoading(false);
      return;
    }

    try {
      if (isBulkSharing) {
        if (tabIndex === 2) {
          // Handle bulk email sending
          if (!isBulkSharingFiles) {
            toast.error('Email sharing is currently only supported for files');
            setLoading(false);
            return;
          }

          const fileIds = files!.map(f => f.id);

          try {
            const response = await api.post('/api/email/send', {
              type: 'files',
              fileIds,
              recipients: recipientValue,
              message: emailMessage,
            });

            if (response.data.success) {
              toast.success(response.data.message);
              setCurrentInputValue('');
              setRecipients({ value: [] });
              setEmailMessage('');
              onClose();
            } else {
              toast.error(response.data.message || 'Failed to send email');
            }
          } catch (error) {
            console.error('Email error:', error);
            toast.error(getErrorMessage(error));
          }
          setLoading(false);
          return;
        } else if (tabIndex === 1) {
          // One invite per item, combined into one link the share page accepts in one request.
          const { links, failedItems, rateLimitMessage, total } = await shareInBatches(recipientValue, description);

          if (links.length > 0) {
            const inviteIds = links.map(link => {
              const linkParts = link.split('/share/');
              return linkParts[linkParts.length - 1];
            });
            const baseUrl = links[0].split('/share/')[0];
            setGeneratedLink(`${baseUrl}/share/${inviteIds.join(',')}`);
          }

          if (rateLimitMessage) {
            showRateLimitedBulkFeedback(
              rateLimitMessage,
              links.length,
              total,
              itemType,
              failedItems,
              'Generated links for',
              'No link for'
            );
          } else {
            showBulkFeedback(links.length, failedItems, itemType, 'generated links for');
          }
        } else {
          const { okCount, failedItems, rateLimitMessage, total } = await shareInBatches(recipientValue, description);

          const result = rateLimitMessage
            ? showRateLimitedBulkFeedback(rateLimitMessage, okCount, total, itemType, failedItems)
            : showBulkFeedback(okCount, failedItems, itemType, 'shared');
          if (result === 'failure') {
            setLoading(false);
            return; // Don't close modal if all failed
          }

          // Close modal for "By Users" sharing (even on partial success)
          setCurrentInputValue('');
          setRecipients({ value: [] });
          onClose();
        }
      } else {
        // Handle single file/session sharing
        if (!id) {
          toast.error('Cannot share: No ID provided');
          setLoading(false);
          return;
        }

        if (tabIndex === 2) {
          // Handle single item email sending
          if (type !== InviteType.FabFile) {
            toast.error('Email sharing is currently only supported for files');
            setLoading(false);
            return;
          }

          try {
            const response = await api.post('/api/email/send', {
              type: 'files',
              fileIds: [id],
              recipients: recipientValue,
              message: emailMessage,
            });

            if (response.data.success) {
              toast.success(response.data.message);
              setCurrentInputValue('');
              setRecipients({ value: [] });
              setEmailMessage('');

              setTimeout(() => {
                onClose();
              }, 100);
            } else {
              toast.error(response.data.message || 'Failed to send email');
            }
          } catch (error) {
            console.error('Email error:', error);
            toast.error(getErrorMessage(error));
          }
          setLoading(false);
          return;
        }

        const result = await shareDocument.mutateAsync({
          description,
          recipients: recipientValue,
          id: id,
          type,
          permissions: permissions.value,
        });

        if (tabIndex === 0) {
          // Sharing by users. Report the server-resolved, deduped recipient count (e.g. an
          // email and that same person's username collapse to one), not the raw typed count.
          const sharedCount = result?.recipients?.pending?.length ?? recipientValue.length;
          toast.success(`Successfully shared ${displayName} to ${sharedCount} recipient${sharedCount > 1 ? 's' : ''}`);

          // Clear input and close modal after showing toast
          setCurrentInputValue('');
          setRecipients({ value: [] });

          // Delay closing to ensure toast is visible
          setTimeout(() => {
            onClose();
          }, 100);
        }
      }
    } catch (error) {
      // Single-item failures are toasted by useShareDocument's onError above; bulk failures
      // are aggregated by shareInBatches. Just log here to avoid a duplicate toast.
      if (!isBulkSharing) {
        console.error('Error in sharing:', error);
      }
    } finally {
      if (isBulkSharing) {
        setLoading(false);
      }
    }
  };

  useEffect(() => {
    if (tabIndex !== 1) return;
    // Only set individual link for single file sharing, not bulk sharing
    // revokedLink keeps a link that was just turned off from coming back on a tab switch.
    if (!isBulkSharing && shareDocument.data && shareDocument.data.link && shareDocument.data.link !== revokedLink) {
      setGeneratedLink(shareDocument.data.link);
    }
  }, [tabIndex, shareDocument.data, isBulkSharing, revokedLink]);

  const labelSx = (theme: Theme) => ({
    color: theme.palette.text.primary,
    leadingTrim: 'both',
    textEdge: 'cap',
    fontSize: '14px',
    fontStyle: 'normal',
    fontWeight: '600',
  });

  const handleUserDelete = async (userId: string) => {
    if (memberMutationPending) return;
    const confirmationVersion = sharedUsersVersion.current;
    // The chip's UsernameText has already fetched this user into the cache.
    const recipientLabel = getUserDisplayLabel(
      queryClient.getQueryData<UserIdentityFields>(userQueryKey(userId)),
      true
    );
    confirm({
      title: `Revoke sharing for user`,
      description: recipientLabel
        ? `Are you sure you want to revoke sharing for ${recipientLabel}?`
        : 'Are you sure you want to revoke sharing for this user?',
      onOk: () => {
        // Only notebook-owner writes compete with the open-time membership read.
        // Ignore responses after a resource switch.
        const version =
          canSetMemberRole && sharedUsersVersion.current === confirmationVersion
            ? ++sharedUsersVersion.current
            : confirmationVersion;
        revokeUserSharing.mutate(
          { type: type as InviteType.FabFile | InviteType.Session, id: id!, userId },
          {
            onSuccess: () => {
              if (sharedUsersVersion.current === version) {
                setSharedUsers(previous => previous.filter(user => String(user.userId) !== userId));
              }
            },
          }
        );
      },
      onCancel: () => {},
    });
  };

  // Generate file list display for bulk sharing
  const fileListDisplay = isBulkSharing
    ? (() => {
        if (isBulkSharingFiles && files) {
          const fileNames = files.map(f => f.fileName).join(', ');
          return fileNames.length > 100 ? `${fileNames.substring(0, 100)}...` : fileNames;
        } else if (isBulkSharingSessions && sessions) {
          const sessionNames = sessions.map(s => s.name).join(', ');
          return sessionNames.length > 100 ? `${sessionNames.substring(0, 100)}...` : sessionNames;
        }
        return '';
      })()
    : '';

  return (
    <Modal
      className="share-modal"
      open={open}
      onClose={onClose}
      sx={{ display: 'flex', justifyContent: 'center', alignItems: 'center' }}
    >
      <Sheet
        className="share-modal-content"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        sx={{
          width: '660px',
          maxWidth: '95vw',
          maxHeight: 'calc(100dvh - 32px)',
          display: 'flex',
          flexDirection: 'column',
          position: 'relative',
          boxShadow: 'lg',
          padding: '0px',
        }}
      >
        <ModalClose aria-label="Close" />
        <Box textAlign={'center'} sx={{ flexShrink: 0, px: '48px' }}>
          <Typography
            id={titleId}
            mt={'30px'}
            mb={'20px'}
            component={'h2'}
            level="h4"
            sx={{ overflowWrap: 'anywhere' }}
          >
            Share {type === InviteType.Session ? 'Notebook' : type} - {displayName}
          </Typography>
          {type === InviteType.Session && (!ownerId || ownerId === currentUser?.id) && (
            <Typography
              level="body-sm"
              sx={{ mt: -1.5, mb: 2, color: 'text.secondary' }}
              data-testid="share-modal-files-note"
            >
              {isBulkSharing
                ? 'People you share with can open the files you added to these notebooks.'
                : 'People you share with can open the files you added to this notebook.'}
            </Typography>
          )}
        </Box>

        <Box data-testid="share-modal-body" sx={{ minHeight: 0, overflowY: 'auto', overflowX: 'hidden' }}>
          {isBulkSharing && (
            <Typography level="body-sm" textAlign="center" sx={{ mb: 2, px: 2, color: 'text.secondary' }}>
              {isBulkSharingSessions ? 'Notebooks' : 'Files'}: {fileListDisplay}
            </Typography>
          )}

          <Tabs
            className="share-modal-tabs"
            value={tabIndex}
            onChange={(_, newValue) => setTabIndex(newValue as number)}
            aria-label="Share Modal tab"
          >
            <TabList
              variant="plain"
              sx={theme => ({
                fontSize: 'small',
                padding: '1em 2em',
                borderBottom: `1px solid ${brandAlpha[600][20]}`,
                borderColor: 'border.light',
                boxShadow: 'unset',
                gap: '5px',
                [theme.breakpoints.down('sm')]: { padding: '1em' },
              })}
            >
              <Tooltip title={'By Users'}>
                <Tab
                  className="share-modal-tab"
                  sx={theme => ({
                    width: '33.33%',
                    minWidth: 0,
                    height: '35px',
                    borderRadius: '10px',
                    [theme.breakpoints.down('sm')]: { px: 0.5 },
                  })}
                  color="primary"
                  variant={'soft'}
                >
                  <GroupIcon /> By Users
                </Tab>
              </Tooltip>
              <Tooltip title={linkBlockedReason || 'By Link'}>
                <Tab
                  data-testid="share-modal-link-tab"
                  sx={theme => ({
                    width: '33.33%',
                    minWidth: 0,
                    borderRadius: '10px',
                    [theme.breakpoints.down('sm')]: { px: 0.5 },
                  })}
                  color="primary"
                  variant={'soft'}
                >
                  <ShareIcon /> By Link
                </Tab>
              </Tooltip>
              <Tooltip title={'Via Email'}>
                <Tab
                  sx={theme => ({
                    width: '33.33%',
                    minWidth: 0,
                    borderRadius: '10px',
                    [theme.breakpoints.down('sm')]: { px: 0.5 },
                  })}
                  color="primary"
                  variant={'soft'}
                >
                  <EmailIcon /> Email
                </Tab>
              </Tooltip>
            </TabList>

            <Box sx={{ padding: '2em' }}>
              {linkBlockedReason && (
                <Typography level="body-sm" color="warning" data-testid="share-modal-policy-explanation">
                  {linkBlockedReason}
                </Typography>
              )}
              {sharingPolicy && !sharingPolicy.allowExternalSharing && (
                <Typography level="body-sm">
                  Only organization members
                  {sharingPolicy.allowedDomains.length
                    ? ` and recipients at ${sharingPolicy.allowedDomains.join(', ')}`
                    : ''}{' '}
                  can receive this share.
                </Typography>
              )}
              <form onSubmit={handleShareSubmit}>
                <Box sx={{ display: 'grid', gap: '1em' }}>
                  {tabIndex !== 2 && (
                    <FormControl id="description">
                      <FormLabel sx={labelSx} id="description-label" data-testid="share-modal-description-label">
                        Description (Optional)
                      </FormLabel>
                      <Textarea
                        className="share-modal-description"
                        minRows={4}
                        variant={'outlined'}
                        name={'description'}
                        slotProps={{
                          textarea: {
                            maxLength: MAX_INVITE_MESSAGE_LENGTH,
                            'data-testid': 'share-modal-description-input',
                          },
                        }}
                        placeholder={
                          isBulkSharing
                            ? `Description for others to understand what you are sharing (${itemCount} files)...`
                            : 'Description for others to view to understand what you are sharing...'
                        }
                      />
                    </FormControl>
                  )}
                  {(tabIndex === 0 || tabIndex === 2) && (
                    <FormControl id="recipients">
                      <FormLabel sx={labelSx} id="recipients-label">
                        {tabIndex === 2 ? 'Email Recipients' : 'Recipients'}
                      </FormLabel>
                      <Autocomplete
                        className="share-modal-recipients"
                        slotProps={{
                          wrapper: {
                            style: {
                              alignItems: 'flex-start',
                            },
                          },
                          input: {
                            'data-testid': 'share-modal-recipients-input',
                          },
                        }}
                        sx={{ width: '100%', '--Input-minHeight': '100px' }}
                        value={recipients.value}
                        onChange={(_, value) => {
                          // Filter out current user's email/username/id (only for "By Users" tab).
                          // isSelfShareRecipient itself treats a not-yet-loaded currentUser as
                          // "nothing to compare against" (returns false), so this never drops
                          // every recipient just because currentUser hasn't loaded yet.
                          if (tabIndex === 0) {
                            const filteredValue = value.filter(
                              recipient => !isSelfShareRecipient(recipient, currentUser)
                            );
                            if (filteredValue.length !== value.length) {
                              setRecipients({ value: filteredValue, error: 'You cannot share files to yourself' });
                            } else {
                              setRecipients({ value: filteredValue, error: null });
                            }
                          } else {
                            setRecipients({ value, error: null });
                          }
                        }}
                        inputValue={currentInputValue}
                        onInputChange={(_, newInputValue) => setCurrentInputValue(newInputValue)}
                        error={(recipients?.error ?? '').length > 0}
                        multiple
                        freeSolo
                        name={'recipients'}
                        placeholder={
                          tabIndex === 2
                            ? 'Enter email addresses - press Enter to add multiple'
                            : 'Enter email or username - press Enter to add multiple recipients'
                        }
                        options={[]}
                        disableClearable={true}
                      />
                      <FormHelperText>
                        <Typography level={'body-xs'} color={'danger'}>
                          {recipients?.error ?? ''}
                        </Typography>
                      </FormHelperText>
                    </FormControl>
                  )}
                  {tabIndex === 2 && (
                    <FormControl id="emailMessage">
                      <FormLabel sx={labelSx} id="emailMessage-label">
                        Personal Message (Optional)
                      </FormLabel>
                      <Textarea
                        className="share-modal-email-message"
                        minRows={3}
                        slotProps={{
                          textarea: {
                            maxLength: MAX_EMAIL_MESSAGE_LENGTH,
                            'data-testid': 'share-modal-email-message-input',
                          },
                        }}
                        variant={'outlined'}
                        value={emailMessage}
                        onChange={e => setEmailMessage(e.target.value)}
                        placeholder="Add a personal message to include in the email..."
                      />
                      <FormHelperText data-testid="share-modal-email-message-count">
                        {emailMessage.length}/{MAX_EMAIL_MESSAGE_LENGTH}
                      </FormHelperText>
                    </FormControl>
                  )}
                </Box>

                {isBulkSharing && completedShares > 0 && completedShares < itemCount && (
                  <Box sx={{ mt: 2 }}>
                    <Typography level="body-sm" color="primary">
                      Progress: {completedShares}/{itemCount} files shared
                    </Typography>
                  </Box>
                )}

                {tabIndex === 1 && (
                  <Typography level="body-xs" data-testid="share-modal-link-access-note" sx={{ mt: '10px' }}>
                    {/* Accepting a notebook link also grants its attached files, but only the ones the
                      inviter holds `share` on (sharingService/accept.ts), hence "allowed to share". */}
                    {isBulkSharingSessions ? (
                      "Anyone with the link can open these notebooks after signing in, along with the attached files you're allowed to share. Links keep working until you turn them off from each notebook's Share menu."
                    ) : !isBulkSharing && type === InviteType.Session ? (
                      <>
                        {
                          "Anyone with the link can open this notebook after signing in, along with the attached files you're allowed to share."
                        }{' '}
                        {linkExpiryNote}
                      </>
                    ) : (
                      <>
                        Anyone with the link can open {isBulkSharing ? 'these items' : `this ${itemType}`} after signing
                        in, and can share it on. {linkExpiryNote}
                      </>
                    )}
                  </Typography>
                )}

                {generatedLink && (
                  <Box mt={'15px'} display={'flex'} gap={'10px'} alignItems={'flex-start'}>
                    {/* Text rather than an Input, so the whole URL wraps into view on a narrow screen. */}
                    <Typography
                      className="share-modal-generated-link"
                      data-testid="share-modal-generated-link"
                      level="body-sm"
                      sx={theme => ({
                        flex: 1,
                        minWidth: 0,
                        overflowWrap: 'anywhere',
                        userSelect: 'all',
                        p: '6px 10px',
                        border: `1px solid ${theme.palette.divider}`,
                        borderRadius: '6px',
                      })}
                    >
                      {generatedLink}
                    </Typography>
                    <IconButton
                      className="share-modal-copy-button"
                      data-testid="share-modal-copy-button"
                      aria-label="Copy link"
                      variant={copied ? 'solid' : 'outlined'}
                      color={copied ? 'success' : 'neutral'}
                      onClick={() => handleCopyToClipboard(generatedLink)}
                    >
                      <ContentCopyIcon />
                    </IconButton>
                  </Box>
                )}

                <Box mt={'15px'} display={'flex'} justifyContent={'flex-end'} gap={'10px'}>
                  {tabIndex === 1 && canTurnOffLinks && (
                    <Button
                      data-testid="share-modal-turn-off-links-button"
                      variant={'outlined'}
                      color={'danger'}
                      loading={cancelInvites.isPending}
                      onClick={handleTurnOffLinks}
                    >
                      Turn off links
                    </Button>
                  )}
                  <Button
                    className="share-modal-submit-button"
                    data-testid="share-modal-submit-button"
                    disabled={loading || (tabIndex === 1 && !!linkBlockedReason)}
                    type={'submit'}
                    sx={{ minWidth: { xs: 0, sm: '200px' }, flex: { xs: 1, sm: 'none' } }}
                    variant={'solid'}
                    color={'success'}
                  >
                    {loading ? (
                      <CircularProgress className="share-modal-loading-indicator" />
                    ) : tabIndex === 0 ? (
                      'Share'
                    ) : tabIndex === 1 ? (
                      'Generate'
                    ) : (
                      'Send Email'
                    )}
                  </Button>
                </Box>
              </form>
            </Box>
          </Tabs>
          {sharedUsers && sharedUsers.length > 0 && (tabIndex === 0 || canSetMemberRole) && !isBulkSharing && (
            <Box>
              <Divider>
                <Chip
                  variant="soft"
                  size="md"
                  sx={theme => ({
                    backgroundColor: theme.palette.notebooklist.focusedBackground,
                    // Divider's ::before/::after bases fill the row; without this the label truncates
                    flexShrink: 0,
                  })}
                >
                  Shared To
                </Chip>
              </Divider>
              <Box
                sx={theme => ({
                  minHeight: '1em',
                  padding: '1em',
                  margin: '1em',
                  border: `1px solid ${theme.palette.shareModal.sharedUsersBorder}`,
                  background: 'background.panel',
                  borderRadius: '10px',
                })}
              >
                {sharedUsers.map(user => {
                  const chip = (
                    <UsernameText
                      key={user.userId}
                      id={user.userId as string}
                      parent={props => (
                        <Chip
                          variant="soft"
                          size="md"
                          color="primary"
                          sx={theme => ({
                            backgroundColor: theme.palette.notebooklist.focusedBackground,
                            width: canSetMemberRole ? '100%' : '500px',
                            [theme.breakpoints.down('sm')]: { width: 'auto', maxWidth: '100%' },
                          })}
                          endDecorator={
                            <ChipDelete
                              data-testid="share-modal-recipient-revoke-btn"
                              disabled={memberMutationPending}
                              onClick={() => handleUserDelete(user.userId as string)}
                            />
                          }
                          data-testid="share-modal-recipient-chip"
                          {...props}
                        />
                      )}
                      useEmail
                      fallbackLabel="Unknown user"
                    />
                  );
                  if (!canSetMemberRole) return chip;
                  // Outside the Chip: Joy turns off pointer events on a non-clickable chip's content.
                  return (
                    <Box key={user.userId} sx={{ display: 'flex', alignItems: 'center', gap: 1, mb: 0.5 }}>
                      <Box sx={{ flex: 1, minWidth: 0 }}>{chip}</Box>
                      {!user.projectId && !user.sessionId && (
                        <Select
                          size="sm"
                          variant="outlined"
                          data-testid="share-modal-member-role-select"
                          value={user.permissions?.includes(Permission.update) ? 'edit' : 'view'}
                          disabled={memberMutationPending}
                          onChange={(_, value) => value && handleMemberRoleChange(user, value === 'edit')}
                          sx={{ minWidth: 112 }}
                          // Joy's default popup layer sits under the modal.
                          slotProps={{ listbox: { sx: { zIndex: 1500 } } }}
                        >
                          <Option value="view" data-testid="share-modal-member-role-view">
                            Can view
                          </Option>
                          <Option value="edit" data-testid="share-modal-member-role-edit">
                            Can edit
                          </Option>
                        </Select>
                      )}
                    </Box>
                  );
                })}
              </Box>
            </Box>
          )}
          {!isBulkSharing && !!id && type === InviteType.Session && (
            <NotebookSpaceShares sessionId={id} open={open} onNavigate={onClose} />
          )}
        </Box>
      </Sheet>
    </Modal>
  );
};

export default ShareDocumentModal;
