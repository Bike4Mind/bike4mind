import { Dropdown, List, ListItem, ListItemDecorator, Menu, MenuButton, MenuItem, Typography } from '@mui/joy';
import FolderOpenOutlinedIcon from '@mui/icons-material/FolderOpenOutlined';
import InsertDriveFileOutlinedIcon from '@mui/icons-material/InsertDriveFileOutlined';
import { useTranslation } from 'react-i18next';
import type { ISessionDocument } from '@bike4mind/common';
import { useUser } from '@client/app/contexts/UserContext';
import { useGetSessionAttachments } from '@client/app/hooks/data/fabFileQueries';
import { openFileInChatViewer } from '@client/app/hooks/useSessionLayout';

/** The pinned files of someone else's notebook that the viewer can open, and a count of its files they cannot. */
export function NotebookFilesButton({ session }: { session: ISessionDocument }) {
  const { t } = useTranslation();
  const currentUserId = useUser(s => s.currentUser?.id);
  const isReader = !!currentUserId && String(session.userId) !== currentUserId;
  const pinnedIds = (session.knowledgeIds ?? []).map(id => id.toLowerCase());
  const { data } = useGetSessionAttachments(session.id, pinnedIds, { enabled: isReader });

  if (!isReader || !data) return null;
  const pinned = new Set(pinnedIds);
  const files = data.files.filter(file => pinned.has(file.id));
  const { omittedCount } = data;
  if (files.length === 0 && omittedCount === 0) return null;

  return (
    <Dropdown>
      <MenuButton
        data-testid="session-notebook-files-btn"
        aria-label={t('session.notebookFiles.label', 'Files in this notebook')}
        size="sm"
        variant="outlined"
        color="neutral"
        startDecorator={<FolderOpenOutlinedIcon fontSize="small" />}
        sx={{ flexShrink: 0 }}
      >
        {t('session.notebookFiles.button', 'Files')}
      </MenuButton>
      <Menu
        data-testid="session-notebook-files-menu"
        size="sm"
        placement="top-end"
        sx={{ width: 320, maxWidth: 'calc(100vw - 32px)', maxHeight: '50vh', overflow: 'auto' }}
      >
        {files.map(file => (
          <MenuItem
            key={file.id}
            data-testid={`session-notebook-files-item-${file.id}`}
            title={file.fileName}
            onClick={() => openFileInChatViewer(file, null)}
          >
            <ListItemDecorator>
              <InsertDriveFileOutlinedIcon fontSize="small" />
            </ListItemDecorator>
            <Typography level="body-sm" noWrap sx={{ minWidth: 0 }}>
              {file.fileName}
            </Typography>
          </MenuItem>
        ))}
        {omittedCount > 0 && (
          <List component="div" size="sm" sx={{ p: 0 }}>
            <ListItem component="div">
              <Typography level="body-xs" textColor="text.tertiary" data-testid="session-notebook-files-omitted">
                {omittedCount === 1
                  ? t('session.notebookFiles.omittedOne', "1 file in this notebook isn't shared with you")
                  : t('session.notebookFiles.omittedMany', "{{count}} files in this notebook aren't shared with you", {
                      count: omittedCount,
                    })}
              </Typography>
            </ListItem>
          </List>
        )}
      </Menu>
    </Dropdown>
  );
}
