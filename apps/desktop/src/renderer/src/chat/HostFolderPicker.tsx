import { useCallback, useEffect, useRef, useState } from 'react';
import Alert from '@mui/joy/Alert';
import Box from '@mui/joy/Box';
import Button from '@mui/joy/Button';
import Chip from '@mui/joy/Chip';
import DialogActions from '@mui/joy/DialogActions';
import DialogContent from '@mui/joy/DialogContent';
import DialogTitle from '@mui/joy/DialogTitle';
import IconButton from '@mui/joy/IconButton';
import Input from '@mui/joy/Input';
import List from '@mui/joy/List';
import ListItem from '@mui/joy/ListItem';
import ListItemButton from '@mui/joy/ListItemButton';
import ListItemDecorator from '@mui/joy/ListItemDecorator';
import ListSubheader from '@mui/joy/ListSubheader';
import Modal from '@mui/joy/Modal';
import ModalDialog from '@mui/joy/ModalDialog';
import Typography from '@mui/joy/Typography';
import type { RecentFolder } from '@shared/chat';
import { isValidFolderName } from '@shared/hostProtocol';
import { hostChat, type FolderListing } from '../host/hostChat';
import { hostServes, useHostEntries } from '../host/hostRegistry';
import { ArrowUpIcon, FolderIcon } from './icons';
import { thinScrollbarSx } from './layout';

/** The calls the picker makes; hostChat's by default, a fake in tests. */
export type FolderSource = {
  browse(hostId: string, path?: string): Promise<FolderListing>;
  recent(hostId: string): Promise<RecentFolder[]>;
  createFolder(hostId: string, parent: string, name: string): Promise<{ path: string }>;
};

const hostFolderSource: FolderSource = {
  browse: (hostId, path) => hostChat.browseFolder(hostId, path),
  recent: hostId => hostChat.listRecentFolders(hostId),
  createFolder: (hostId, parent, name) => hostChat.createFolder(hostId, parent, name),
};

const message = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/**
 * Picks a project folder on a host Desktop does not run on, where the native dialog cannot look.
 * Browses with `fs/browse` (directories only, starting at the host's home) and offers the host's
 * `project/recent` list first; the path field also takes a typed path. The local host keeps the
 * native dialog; see ProjectChip.
 */
export function HostFolderPicker({
  hostId,
  hostLabel,
  onPick,
  onClose,
  source = hostFolderSource,
  canCreateFolder,
}: {
  hostId: string;
  /** The host's name as the user knows it, for the title. */
  hostLabel: string;
  onPick: (path: string) => void;
  onClose: () => void;
  source?: FolderSource;
  /** Whether to offer New folder; by default, whether the host serves fs/createDirectory. */
  canCreateFolder?: boolean;
}) {
  const hostEntries = useHostEntries();
  const offerNewFolder = canCreateFolder ?? hostServes(hostId, 'fs/createDirectory', hostEntries);
  const [listing, setListing] = useState<FolderListing | null>(null);
  const [recent, setRecent] = useState<readonly RecentFolder[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  // What the path field shows: the current folder until the user types over it.
  const [draft, setDraft] = useState('');
  // The name being typed for a new folder; null while that field is closed.
  const [newFolderName, setNewFolderName] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  // Only the latest browse may apply: a slow answer for a folder the user already left must not
  // replace the one they are in.
  const latest = useRef(0);

  /** Browses `path` (the host's home when omitted); resolves to the listing it applied, or null. */
  const browse = useCallback(
    async (path?: string): Promise<FolderListing | null> => {
      const ticket = ++latest.current;
      setLoading(true);
      setError(null);
      try {
        const next = await source.browse(hostId, path);
        if (ticket !== latest.current) return null;
        setListing(next);
        return next;
      } catch (cause) {
        if (ticket === latest.current) setError(message(cause));
        return null;
      } finally {
        if (ticket === latest.current) setLoading(false);
      }
    },
    [hostId, source]
  );

  useEffect(() => {
    if (listing) setDraft(listing.path);
  }, [listing]);

  // The host expands `~` and relative paths; an empty field means its home.
  const typedPath = () => draft.trim() || undefined;
  const dirty = !!listing && draft.trim() !== listing.path;
  // Navigation waits for a create too, so its closing browse never yanks the user back.
  const busy = loading || creating;

  /** The folder the path field shows, browsed first when the user typed a path not yet entered. */
  const shownFolder = async (): Promise<FolderListing | null> => (dirty ? browse(typedPath()) : listing);

  const createFolder = async () => {
    if (!listing || newFolderName === null || busy) return;
    const name = newFolderName.trim();
    if (!isValidFolderName(name)) {
      setError('A folder name cannot be empty, "." or "..", too long, or contain / or \\.');
      return;
    }
    setCreating(true);
    setError(null);
    try {
      const parent = await shownFolder();
      if (!parent) return;
      const created = await source.createFolder(hostId, parent.path, name);
      setNewFolderName(null);
      await browse(created.path);
    } catch (cause) {
      setError(message(cause));
    } finally {
      setCreating(false);
    }
  };

  const choose = async () => {
    const folder = await shownFolder();
    if (folder) onPick(folder.path);
  };

  useEffect(() => {
    void browse();
    let live = true;
    source
      .recent(hostId)
      .then(folders => live && setRecent(folders))
      // The recent list is a shortcut; browsing still works without it.
      .catch((cause: unknown) => console.warn(`Could not read the recent folders of host ${hostId}`, cause));
    return () => {
      live = false;
    };
  }, [hostId, source, browse]);

  const visible = listing?.entries.filter(entry => !entry.isHidden) ?? [];

  return (
    <Modal open onClose={onClose}>
      <ModalDialog data-testid="host-folder-picker" sx={{ width: 520, maxWidth: 'calc(100vw - 32px)' }}>
        <DialogTitle>Open folder on {hostLabel}</DialogTitle>
        <DialogContent sx={{ gap: 1 }}>
          <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.5, minWidth: 0 }}>
            <IconButton
              size="sm"
              variant="plain"
              aria-label="Parent folder"
              disabled={!listing?.parent || busy}
              onClick={() => listing?.parent && void browse(listing.parent)}
              data-testid="host-folder-picker-up-btn"
            >
              <ArrowUpIcon />
            </IconButton>
            <Input
              size="sm"
              value={draft}
              disabled={busy}
              placeholder="~"
              onChange={event => setDraft(event.target.value)}
              onKeyDown={event => {
                if (event.key === 'Enter') {
                  event.preventDefault();
                  void browse(typedPath());
                }
              }}
              sx={{ flex: 1, minWidth: 0 }}
              slotProps={{ input: { 'aria-label': 'Folder path', 'data-testid': 'host-folder-picker-path-input' } }}
            />
            <Button
              size="sm"
              variant="outlined"
              color="neutral"
              disabled={busy}
              onClick={() => void browse(typedPath())}
              data-testid="host-folder-picker-go-btn"
            >
              Go
            </Button>
            {offerNewFolder && (
              <Button
                size="sm"
                variant="plain"
                color="neutral"
                disabled={!listing || busy || newFolderName !== null}
                onClick={() => {
                  setError(null);
                  setNewFolderName('');
                }}
                data-testid="host-folder-picker-new-folder-btn"
              >
                New folder
              </Button>
            )}
          </Box>
          {newFolderName !== null && (
            <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.5 }}>
              <Input
                size="sm"
                autoFocus
                value={newFolderName}
                disabled={creating}
                placeholder="Folder name"
                onChange={event => setNewFolderName(event.target.value)}
                onKeyDown={event => {
                  if (event.key === 'Enter') {
                    event.preventDefault();
                    void createFolder();
                  } else if (event.key === 'Escape') {
                    // Closes this field, not the picker around it.
                    event.preventDefault();
                    event.stopPropagation();
                    setNewFolderName(null);
                  }
                }}
                sx={{ flex: 1, minWidth: 0 }}
                slotProps={{
                  input: { 'aria-label': 'New folder name', 'data-testid': 'host-folder-picker-new-folder-input' },
                }}
              />
              <Button
                size="sm"
                loading={creating}
                disabled={loading}
                onClick={() => void createFolder()}
                data-testid="host-folder-picker-new-folder-create-btn"
              >
                Create
              </Button>
              <Button
                size="sm"
                variant="plain"
                color="neutral"
                disabled={creating}
                onClick={() => setNewFolderName(null)}
                data-testid="host-folder-picker-new-folder-cancel-btn"
              >
                Cancel
              </Button>
            </Box>
          )}
          {error && (
            <Alert color="danger" size="sm" data-testid="host-folder-picker-error">
              {error}
            </Alert>
          )}
          <List size="sm" sx={{ maxHeight: 360, overflow: 'auto', ...thinScrollbarSx }}>
            {recent.length > 0 && (
              <ListItem nested>
                <ListSubheader>Recent</ListSubheader>
                <List size="sm">
                  {recent.map(folder => (
                    <ListItem key={folder.path}>
                      <ListItemButton
                        onClick={() => onPick(folder.path)}
                        disabled={busy}
                        title={folder.path}
                        data-testid="host-folder-picker-recent-item"
                      >
                        <ListItemDecorator>
                          <FolderIcon />
                        </ListItemDecorator>
                        {folder.name}
                      </ListItemButton>
                    </ListItem>
                  ))}
                </List>
              </ListItem>
            )}
            <ListItem nested>
              <ListSubheader>Folders</ListSubheader>
              <List size="sm">
                {visible.map(entry => (
                  <ListItem key={entry.path}>
                    <ListItemButton
                      disabled={busy}
                      onClick={() => void browse(entry.path)}
                      data-testid="host-folder-picker-entry"
                    >
                      <ListItemDecorator>
                        <FolderIcon />
                      </ListItemDecorator>
                      <Typography noWrap sx={{ flex: 1, minWidth: 0 }}>
                        {entry.name}
                      </Typography>
                      {entry.isGitRepository && (
                        <Chip size="sm" variant="soft">
                          git
                        </Chip>
                      )}
                    </ListItemButton>
                  </ListItem>
                ))}
                {!loading && !error && visible.length === 0 && (
                  <ListItem>
                    <Typography level="body-xs" data-testid="host-folder-picker-empty">
                      No folders here.
                    </Typography>
                  </ListItem>
                )}
              </List>
            </ListItem>
          </List>
          {listing?.truncated && (
            <Typography level="body-xs" data-testid="host-folder-picker-truncated">
              Showing the first {listing.entries.length} entries.
            </Typography>
          )}
        </DialogContent>
        <DialogActions>
          <Button disabled={!listing || busy} onClick={() => void choose()} data-testid="host-folder-picker-choose-btn">
            Open this folder
          </Button>
          <Button variant="plain" color="neutral" onClick={onClose} data-testid="host-folder-picker-cancel-btn">
            Cancel
          </Button>
        </DialogActions>
      </ModalDialog>
    </Modal>
  );
}
