import Box from '@mui/joy/Box';
import type { PermissionsState } from '@shared/permissions';
import type { Story, StoryDefault } from '../stories/ladleTypes';
import { PermissionsSettings } from './PermissionsSettings';

export default { title: 'Settings' } satisfies StoryDefault;

const WORKTREE = '/work/repo/.b4m/worktrees/feature';

/** A chat in a git worktree that borrows the main checkout's gitignored local file. */
const worktreeState: PermissionsState = {
  shareClaudeCode: true,
  user: [],
  projects: [],
  signingProjects: ['/Users/demo/code/app'],
  claudeCode: [
    {
      id: 'cc-user',
      label: 'Claude Code user',
      path: '~/.claude/settings.json',
      status: 'loaded',
      rules: [{ rule: 'Bash(git status:*)', list: 'allow' }],
      additionalDirectories: [],
    },
    {
      id: `cc-project-local-main:${WORKTREE}`,
      label: `Claude Code project (local, main checkout): ${WORKTREE}`,
      path: '/work/repo/.claude/settings.local.json',
      status: 'loaded',
      rules: [
        { rule: 'Bash(pnpm verify)', list: 'allow' },
        { rule: 'Bash(gh pr view:*)', list: 'allow' },
        { rule: 'Bash(git push:*)', list: 'ask' },
      ],
      additionalDirectories: [],
    },
    {
      id: `cc-project:${WORKTREE}`,
      label: `Claude Code project: ${WORKTREE}`,
      path: `${WORKTREE}/.claude/settings.json`,
      status: 'loaded',
      rules: [{ rule: 'Bash(rm -rf:*)', list: 'deny' }],
      additionalDirectories: [],
    },
  ],
};

export const WorktreeBorrowsMainCheckout: Story = () => {
  const host = window as unknown as { b4m?: Record<string, unknown> };
  host.b4m = { ...host.b4m };
  return (
    <Box sx={{ maxWidth: 720, p: 2 }}>
      <PermissionsSettings state={worktreeState} onState={() => undefined} />
    </Box>
  );
};
