import { useState, type DragEvent, type ReactNode, type SyntheticEvent } from 'react';
import Box from '@mui/joy/Box';
import Button from '@mui/joy/Button';
import Checkbox from '@mui/joy/Checkbox';
import DialogActions from '@mui/joy/DialogActions';
import DialogContent from '@mui/joy/DialogContent';
import DialogTitle from '@mui/joy/DialogTitle';
import Dropdown from '@mui/joy/Dropdown';
import IconButton from '@mui/joy/IconButton';
import Input from '@mui/joy/Input';
import ListDivider from '@mui/joy/ListDivider';
import ListItemDecorator from '@mui/joy/ListItemDecorator';
import Menu from '@mui/joy/Menu';
import MenuButton from '@mui/joy/MenuButton';
import MenuItem from '@mui/joy/MenuItem';
import Modal from '@mui/joy/Modal';
import ModalDialog from '@mui/joy/ModalDialog';
import Stack from '@mui/joy/Stack';
import Tooltip from '@mui/joy/Tooltip';
import Typography from '@mui/joy/Typography';
import { PROJECTS_EXPLAINER, type WebProject } from '@shared/webProjects';
import { ArrowLeftIcon, CheckIcon, ChevronIcon, ExternalLinkIcon, MoreIcon, PlusIcon } from './icons';

/** The same header box as SessionList's group labels, so the Projects label lines up with them. */
const HEADER_SX = { px: 1, pt: 1, pb: 0.25 };

/** The "Projects" label, with a "New project" button on hover or focus like a section header's. */
export function ProjectsLabel({ onNewProject }: { onNewProject: () => void }) {
  return (
    <Stack
      direction="row"
      sx={{
        alignItems: 'center',
        ...HEADER_SX,
        '--projects-actions-opacity': 0,
        '&:hover, &:focus-within': { '--projects-actions-opacity': 1 },
      }}
      data-testid="sidebar-projects-label"
    >
      <Tooltip title={PROJECTS_EXPLAINER} size="sm" variant="soft" placement="top-start">
        <Typography
          level="body-xs"
          textColor="text.tertiary"
          tabIndex={0}
          sx={{ flex: 1, minWidth: 0, fontWeight: 'lg', borderRadius: '4px' }}
        >
          Projects
        </Typography>
      </Tooltip>
      <Tooltip title="New project" size="sm" variant="soft">
        <IconButton
          size="sm"
          variant="plain"
          color="neutral"
          aria-label="New project"
          onClick={onNewProject}
          sx={{ opacity: 'var(--projects-actions-opacity)', transition: 'opacity 120ms' }}
          data-testid="sidebar-projects-new-btn"
        >
          <PlusIcon />
        </IconButton>
      </Tooltip>
    </Stack>
  );
}

/** The project block's quiet one-liners: loading, failed, and an expanded project with no chats. */
export function ProjectsNote({ children, indent = false }: { children: ReactNode; indent?: boolean }) {
  return (
    <Typography
      level="body-xs"
      textColor="text.tertiary"
      sx={{ pl: indent ? 3.5 : 1, pr: 1, py: 0.25 }}
      data-testid="sidebar-projects-note"
    >
      {children}
    </Typography>
  );
}

/**
 * A project's collapsible header: a disclosure chevron and the name, then "+" (new chat in it) and
 * a menu on hover or focus. No folder icon: folders are Code's vocabulary for its own projects.
 */
export function ProjectGroupRow({
  project,
  open,
  onToggle,
  onNewChat,
  onOpenOnWeb,
  dropTarget,
  onDragOver,
  onDrop,
  onDragLeave,
}: {
  project: WebProject;
  open: boolean;
  onToggle: (open: boolean) => void;
  onNewChat: () => void;
  onOpenOnWeb: () => void;
  /** A dragged web chat would land in this project. */
  dropTarget: boolean;
  onDragOver: (event: DragEvent<HTMLElement>) => void;
  onDrop: (event: DragEvent<HTMLElement>) => void;
  onDragLeave: (event: DragEvent<HTMLElement>) => void;
}) {
  const [menuOpen, setMenuOpen] = useState(false);
  return (
    <Stack
      direction="row"
      onDragOver={onDragOver}
      onDrop={onDrop}
      onDragLeave={onDragLeave}
      sx={{
        alignItems: 'center',
        minHeight: '28px',
        borderRadius: '6px',
        '--project-actions-opacity': menuOpen ? 1 : 0,
        '&:hover, &:focus-within': { '--project-actions-opacity': 1, bgcolor: 'neutral.plainHoverBg' },
        ...(dropTarget && { bgcolor: 'primary.softBg', '&:hover': { bgcolor: 'primary.softBg' } }),
      }}
      data-testid="sidebar-project-row"
      data-project-id={project.id}
      data-drop-target={dropTarget ? 'true' : undefined}
    >
      <Box
        component="button"
        type="button"
        aria-expanded={open}
        aria-label={`${open ? 'Hide' : 'Show'} chats in ${project.name}`}
        onClick={() => onToggle(!open)}
        onKeyDown={event => {
          if (event.key === 'ArrowRight' && !open) {
            event.preventDefault();
            onToggle(true);
          } else if (event.key === 'ArrowLeft' && open) {
            event.preventDefault();
            onToggle(false);
          }
        }}
        sx={{
          flex: 1,
          minWidth: 0,
          display: 'flex',
          alignItems: 'center',
          gap: 0.75,
          alignSelf: 'stretch',
          pl: 0.75,
          pr: 0.5,
          border: 0,
          borderRadius: '6px',
          bgcolor: 'transparent',
          color: 'text.primary',
          font: 'inherit',
          textAlign: 'left',
          cursor: 'pointer',
          '&:focus-visible': {
            outline: '2px solid var(--joy-palette-focusVisible)',
            outlineOffset: '-2px',
          },
        }}
        data-testid="sidebar-project-toggle-btn"
      >
        <Box
          sx={{
            display: 'flex',
            flexShrink: 0,
            color: 'text.tertiary',
            transform: open ? 'rotate(90deg)' : 'none',
            transition: 'transform 120ms',
            '@media (prefers-reduced-motion: reduce)': { transition: 'none' },
          }}
        >
          <ChevronIcon open={false} />
        </Box>
        <Typography level="body-sm" noWrap sx={{ fontWeight: 'md', minWidth: 0 }} data-testid="sidebar-project-name">
          {project.name}
        </Typography>
      </Box>
      <Stack
        direction="row"
        sx={{ alignItems: 'center', opacity: 'var(--project-actions-opacity)', transition: 'opacity 120ms' }}
      >
        <IconButton
          size="sm"
          variant="plain"
          color="neutral"
          aria-label={`New chat in ${project.name}`}
          onClick={onNewChat}
          data-testid="sidebar-project-new-chat-btn"
        >
          <PlusIcon />
        </IconButton>
        <Dropdown open={menuOpen} onOpenChange={(_event, next) => setMenuOpen(next)}>
          <MenuButton
            slots={{ root: IconButton }}
            slotProps={{
              root: {
                size: 'sm',
                variant: 'plain',
                color: 'neutral',
                'aria-label': `Options for project ${project.name}`,
                'data-testid': 'sidebar-project-menu-btn',
              },
            }}
          >
            <MoreIcon />
          </MenuButton>
          <Menu size="sm" placement="bottom-end">
            <MenuItem onClick={onNewChat} data-testid="sidebar-project-menu-new-chat-btn">
              New chat in project
            </MenuItem>
            <MenuItem onClick={onOpenOnWeb} data-testid="sidebar-project-open-web-btn">
              <Box sx={{ flex: 1 }}>Open in Bike4Mind web</Box>
              <ExternalLinkIcon />
            </MenuItem>
          </Menu>
        </Dropdown>
      </Stack>
    </Stack>
  );
}

/** The row menu's entry into the project sub-view; disabled, with its reason, for a chat on this computer. */
export function AddToProjectEntry({ webChat, onOpen }: { webChat: boolean; onOpen: (event: SyntheticEvent) => void }) {
  if (!webChat) {
    return (
      <MenuItem
        disabled
        sx={{ flexDirection: 'column', alignItems: 'flex-start', gap: 0 }}
        data-testid="chat-add-to-project-btn"
      >
        <span>Add to project</span>
        <Typography level="body-xs" textColor="inherit">
          Only web chats can join a project
        </Typography>
      </MenuItem>
    );
  }
  return (
    <MenuItem onClick={onOpen} data-testid="chat-add-to-project-btn">
      <Box sx={{ flex: 1 }}>Add to project</Box>
      <ChevronIcon open={false} />
    </MenuItem>
  );
}

/** Shown in place of the row menu's items, like MoveToItems: Joy has no nested menu. */
export function AddToProjectItems({
  projects,
  currentId,
  onPick,
  onRemove,
  onNew,
  onBack,
}: {
  projects: readonly WebProject[];
  currentId: string | undefined;
  onPick: (project: WebProject) => void;
  onRemove: (project: WebProject) => void;
  onNew: () => void;
  onBack: (event: SyntheticEvent) => void;
}) {
  const current = projects.find(project => project.id === currentId);
  return (
    <>
      <MenuItem onClick={onBack} data-testid="chat-project-back-btn">
        <ListItemDecorator>
          <ArrowLeftIcon />
        </ListItemDecorator>
        Add to project
      </MenuItem>
      <Typography
        level="body-xs"
        textColor="text.tertiary"
        sx={{ px: 1.5, pt: 0.25, pb: 0.75, pl: 'calc(var(--ListItemDecorator-size, 1.5rem) + 0.75rem)', maxWidth: 250 }}
        data-testid="chat-project-explainer"
      >
        {PROJECTS_EXPLAINER}
      </Typography>
      <ListDivider />
      {projects.map(project => (
        <MenuItem
          key={project.id}
          selected={project.id === currentId}
          onClick={() => {
            if (project.id !== currentId) onPick(project);
          }}
          data-testid="chat-project-pick-btn"
          data-project-id={project.id}
        >
          <ListItemDecorator>{project.id === currentId && <CheckIcon />}</ListItemDecorator>
          {project.name}
        </MenuItem>
      ))}
      {current && (
        <MenuItem onClick={() => onRemove(current)} data-testid="chat-project-remove-btn">
          <ListItemDecorator />
          Remove from {current.name}
        </MenuItem>
      )}
      {projects.length > 0 && <ListDivider />}
      <MenuItem onClick={onNew} data-testid="chat-project-new-btn">
        <ListItemDecorator>
          <PlusIcon />
        </ListItemDecorator>
        New project...
      </MenuItem>
    </>
  );
}

/**
 * Asked before every add to an existing project: adding shares the chat with everyone the project
 * is shared with, and the API does not say whether anyone else is in it. `onConfirm` resolves to
 * whether the add went through; the dialog shows loading meanwhile and the caller closes it.
 */
export function ShareConfirmDialog({
  project,
  onConfirm,
  onCancel,
}: {
  project: WebProject;
  onConfirm: (dontAskAgain: boolean) => Promise<void>;
  onCancel: () => void;
}) {
  const [dontAsk, setDontAsk] = useState(false);
  const [adding, setAdding] = useState(false);
  const confirm = async () => {
    setAdding(true);
    try {
      await onConfirm(dontAsk);
    } finally {
      setAdding(false);
    }
  };
  return (
    <Modal open onClose={adding ? undefined : onCancel}>
      <ModalDialog
        size="sm"
        role="alertdialog"
        sx={{ width: 'min(360px, 90vw)' }}
        data-testid="project-share-confirm-dialog"
        onKeyDown={event => event.stopPropagation()}
      >
        <DialogTitle>Add this chat to {project.name}?</DialogTitle>
        <DialogContent>Everyone this project is shared with will be able to read this chat.</DialogContent>
        <Checkbox
          size="sm"
          label={`Don't ask again for ${project.name}`}
          checked={dontAsk}
          disabled={adding}
          onChange={event => setDontAsk(event.target.checked)}
          slotProps={{ input: { 'data-testid': 'project-share-dont-ask-checkbox' } }}
        />
        <DialogActions>
          <Button
            size="sm"
            autoFocus
            loading={adding}
            disabled={adding}
            onClick={() => void confirm()}
            data-testid="project-share-confirm-btn"
          >
            Add to project
          </Button>
          <Button
            size="sm"
            variant="plain"
            color="neutral"
            disabled={adding}
            onClick={onCancel}
            data-testid="project-share-cancel-btn"
          >
            Cancel
          </Button>
        </DialogActions>
      </ModalDialog>
    </Modal>
  );
}

/**
 * The SectionNameDialog pattern for a new project. `onSubmit` resolves to whether the project was
 * made; a failure keeps the dialog open with the error under the input.
 */
export function ProjectNameDialog({
  forChat,
  onSubmit,
  onClose,
}: {
  forChat: boolean;
  onSubmit: (name: string) => Promise<boolean>;
  onClose: () => void;
}) {
  const [draft, setDraft] = useState('');
  const [creating, setCreating] = useState(false);
  const [failed, setFailed] = useState(false);
  const name = draft.trim();

  const submit = async () => {
    if (!name || creating) return;
    setCreating(true);
    setFailed(false);
    const made = await onSubmit(name).catch(() => false);
    setCreating(false);
    if (made) onClose();
    else setFailed(true);
  };

  return (
    <Modal open onClose={creating ? undefined : onClose}>
      <ModalDialog
        size="sm"
        sx={{ width: 320 }}
        data-testid="project-name-dialog"
        onKeyDown={event => {
          event.stopPropagation();
          if (event.key === 'Escape' && !creating) onClose();
        }}
      >
        <DialogTitle>New project</DialogTitle>
        <DialogContent>{forChat ? 'The chat is added to the new project.' : PROJECTS_EXPLAINER}</DialogContent>
        <form
          onSubmit={event => {
            event.preventDefault();
            void submit();
          }}
        >
          <Input
            autoFocus
            size="sm"
            value={draft}
            placeholder="Project name"
            onChange={event => setDraft(event.target.value)}
            slotProps={{ input: { 'aria-label': 'Project name', maxLength: 200, 'data-testid': 'project-name-input' } }}
          />
          {failed && (
            <Typography level="body-xs" color="danger" sx={{ mt: 0.75 }} data-testid="project-name-error">
              Could not create the project. Try again.
            </Typography>
          )}
          <DialogActions sx={{ pt: 1.5 }}>
            <Button type="submit" size="sm" disabled={!name} loading={creating} data-testid="project-name-submit-btn">
              Create
            </Button>
            <Button
              size="sm"
              variant="plain"
              color="neutral"
              disabled={creating}
              onClick={onClose}
              data-testid="project-name-cancel-btn"
            >
              Cancel
            </Button>
          </DialogActions>
        </form>
      </ModalDialog>
    </Modal>
  );
}

/**
 * The conversation header's "Project /" before the title. A click reveals the chat in the sidebar
 * (expands its project, scrolls to the row); it navigates nowhere. Shrinks first, to 45% of the
 * header at most, so the title keeps what room there is.
 */
export function ProjectBreadcrumb({ name, onReveal }: { name: string; onReveal: () => void }) {
  return (
    <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.75, minWidth: 0, maxWidth: '45%', flexShrink: 10 }}>
      <Tooltip title="Replies use this project's files and instructions" size="sm" variant="soft">
        <Box
          component="button"
          type="button"
          onClick={onReveal}
          sx={{
            minWidth: 0,
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            whiteSpace: 'nowrap',
            border: 0,
            bgcolor: 'transparent',
            font: 'inherit',
            fontSize: 'sm',
            color: 'text.tertiary',
            px: 0.75,
            py: 0.25,
            ml: -0.75,
            borderRadius: '6px',
            cursor: 'pointer',
            '&:hover, &:focus-visible': { bgcolor: 'neutral.plainHoverBg', color: 'text.primary' },
            '&:focus-visible': { outline: '2px solid var(--joy-palette-focusVisible)', outlineOffset: '-2px' },
          }}
          data-testid="chat-project-breadcrumb"
        >
          {name}
        </Box>
      </Tooltip>
      <Typography level="body-sm" textColor="text.tertiary" aria-hidden sx={{ flexShrink: 0 }}>
        /
      </Typography>
    </Box>
  );
}
