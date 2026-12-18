import Dropdown from '@mui/joy/Dropdown';
import IconButton from '@mui/joy/IconButton';
import ListDivider from '@mui/joy/ListDivider';
import ListItemDecorator from '@mui/joy/ListItemDecorator';
import Menu from '@mui/joy/Menu';
import MenuButton from '@mui/joy/MenuButton';
import MenuItem from '@mui/joy/MenuItem';
import Tooltip from '@mui/joy/Tooltip';
import Typography from '@mui/joy/Typography';
import { useMemo, useState, type ReactNode } from 'react';
import { formatParentChainLine, formatSessionDebugInfo } from '../sessionDebugInfo';
import { readAppInfo } from '../useSessionCopy';
import {
  ArrowUpIcon,
  BranchIcon,
  CopyIcon,
  DocumentIcon,
  FolderIcon,
  MoreIcon,
  PullRequestIcon,
  SubSessionsIcon,
} from '../icons';
import { isMac } from '../platform';
import { agentDebugFacts, parentChainOf, prLinkOf, shortSessionId } from './agentDebugInfo';
import type { AgentView } from './roster';

/** What the shell lends the Agent View for its developer actions; it owns the clipboard toast. */
export interface AgentDevTools {
  /** Puts the text on the clipboard and shows the shared toast; never throws. */
  copyText(text: string | (() => Promise<string>), copiedText: string): Promise<void>;
  /** The provider of the model that ran, from the catalog, for the debug block's Engine line when the session names no engine. */
  engineOf(model: string): string | undefined;
  /** Shows a danger toast with this text. */
  notifyFailure(text: string): void;
}

export interface AgentDevActions {
  copyId(): Promise<void>;
  copyDebugInfo(): Promise<void>;
  copyParentChain(): Promise<void>;
  /** Undefined when the agent has none, so the item shows disabled. */
  copyBranch?(): Promise<void>;
  copyPrLink?(): Promise<void>;
  revealFolder?(): Promise<void>;
  goToParent?(): void;
}

/**
 * The actions behind the details menu and its Mod+C / Mod+Shift+C shortcuts (OrchestratorStage), so
 * both copy exactly the same text.
 */
export function agentDevActions({
  agent,
  agents,
  tools,
  presenting,
  onGoToParent,
}: {
  agent: AgentView;
  agents: readonly AgentView[];
  tools: AgentDevTools;
  presenting: boolean;
  /** Absent when there is no parent to go to from here. */
  onGoToParent?: () => void;
}): AgentDevActions {
  const { branch } = agent;
  const prLink = prLinkOf(agent.pr);
  // A remote host's folder is not on this machine.
  const canReveal = agent.debug?.workingFolder !== undefined && agent.debug.hostId === undefined;
  return {
    copyId: () => tools.copyText(agent.id, 'Session ID copied'),
    copyDebugInfo: () =>
      tools.copyText(
        async () =>
          formatSessionDebugInfo({
            sessionId: agent.id,
            model: agent.model,
            ranModel: agent.debug?.ranModel,
            engine: agent.debug?.engine ?? tools.engineOf(agent.debug?.ranModel || agent.model),
            appInfo: await readAppInfo(),
            subSession: agentDebugFacts(agent, agents, { presenting }),
          }),
        'Debug info copied'
      ),
    copyParentChain: () => tools.copyText(formatParentChainLine(parentChainOf(agent, agents)), 'Parent chain copied'),
    copyBranch: branch ? () => tools.copyText(branch, 'Branch name copied') : undefined,
    copyPrLink: prLink ? () => tools.copyText(prLink, 'PR link copied') : undefined,
    revealFolder: canReveal
      ? async () => {
          const revealed = await window.b4m.chat.revealSessionFolder(agent.id).catch(() => false);
          if (!revealed) tools.notifyFailure("Couldn't open the folder");
        }
      : undefined,
    goToParent: onGoToParent,
  };
}

/** Mod+C copies the id, Mod+Shift+C the debug info; neither while text is selected or being typed. */
export function agentDevShortcutOf(event: KeyboardEvent): 'id' | 'debug' | undefined {
  if (event.defaultPrevented || event.isComposing || event.altKey || event.key.toLowerCase() !== 'c') return undefined;
  if (!(isMac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey)) return undefined;
  const target = event.target;
  if (target instanceof HTMLElement && (target.isContentEditable || target.closest('input, textarea, select'))) {
    return undefined;
  }
  if ((window.getSelection()?.toString() ?? '') !== '') return undefined;
  return event.shiftKey ? 'debug' : 'id';
}

const MOD = isMac ? '⌘' : 'Ctrl+';
const SHIFT = isMac ? '⇧' : 'Shift+';

function Item({
  testId,
  icon,
  label,
  hint,
  onSelect,
}: {
  testId: string;
  icon: ReactNode;
  label: string;
  hint?: string;
  onSelect: (() => unknown) | undefined;
}) {
  return (
    <MenuItem data-testid={testId} disabled={!onSelect} onClick={() => void onSelect?.()}>
      <ListItemDecorator>{icon}</ListItemDecorator>
      {label}
      {hint && (
        <Typography level="body-xs" textColor="text.tertiary" sx={{ ml: 'auto', pl: 2 }}>
          {hint}
        </Typography>
      )}
    </MenuItem>
  );
}

/**
 * The details panel's More menu (AgentPeekDrawer `headerAction`): one home for an agent's ids and
 * developer actions in every layout and scene. App chrome, so it reads the same over any scene skin.
 */
export function AgentDevMenu({
  agentId,
  actions,
  visible = true,
}: {
  agentId: string;
  actions: AgentDevActions;
  /** False while the panel is hidden (the stage settled), which keeps the menu shut. */
  visible?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const label = useMemo(() => shortSessionId(agentId), [agentId]);
  return (
    <Dropdown open={visible && open} onOpenChange={(_event, next) => setOpen(visible && next)}>
      <Tooltip title="More actions" size="sm" placement="bottom">
        <MenuButton
          slots={{ root: IconButton }}
          slotProps={{ root: { size: 'sm', variant: open ? 'soft' : 'plain', color: 'neutral' } }}
          aria-label="More actions"
          data-testid="orchestrator-peek-more-btn"
          sx={{ flexShrink: 0, minWidth: 26, minHeight: 26, '--IconButton-size': '26px' }}
        >
          <MoreIcon />
        </MenuButton>
      </Tooltip>
      <Menu
        size="sm"
        placement="bottom-end"
        data-testid="orchestrator-peek-more-menu"
        sx={{ minWidth: 230, zIndex: 1500 }}
      >
        <Typography
          level="body-xs"
          textColor="text.tertiary"
          data-testid="orchestrator-peek-more-label"
          sx={{ px: 1.5, pt: 0.5, pb: 0.75 }}
        >
          Session{' '}
          <Typography component="span" fontFamily="code" title={agentId}>
            {label}
          </Typography>
        </Typography>
        <Item
          testId="orchestrator-peek-copy-id-btn"
          icon={<CopyIcon />}
          label="Copy session ID"
          hint={`${MOD}C`}
          onSelect={actions.copyId}
        />
        <Item
          testId="orchestrator-peek-copy-debug-btn"
          icon={<DocumentIcon />}
          label="Copy debug info"
          hint={`${SHIFT}${MOD}C`}
          onSelect={actions.copyDebugInfo}
        />
        <Item
          testId="orchestrator-peek-copy-chain-btn"
          icon={<SubSessionsIcon />}
          label="Copy parent chain"
          onSelect={actions.copyParentChain}
        />
        <ListDivider />
        <Item
          testId="orchestrator-peek-copy-branch-btn"
          icon={<BranchIcon />}
          label="Copy branch name"
          onSelect={actions.copyBranch}
        />
        <Item
          testId="orchestrator-peek-copy-pr-btn"
          icon={<PullRequestIcon />}
          label="Copy PR link"
          onSelect={actions.copyPrLink}
        />
        <ListDivider />
        <Item
          testId="orchestrator-peek-reveal-btn"
          icon={<FolderIcon />}
          label="Reveal working folder"
          onSelect={actions.revealFolder}
        />
        <Item
          testId="orchestrator-peek-parent-btn"
          icon={<ArrowUpIcon />}
          label="Go to parent"
          onSelect={actions.goToParent}
        />
      </Menu>
    </Dropdown>
  );
}
