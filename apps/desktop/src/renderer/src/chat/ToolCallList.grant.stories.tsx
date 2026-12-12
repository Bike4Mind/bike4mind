import Box from '@mui/joy/Box';
import Stack from '@mui/joy/Stack';
import Typography from '@mui/joy/Typography';
import type { ChatToolCall } from '@shared/chat';
import { grantedResultText } from '@shared/directoryRequest';
import { useEffect, useRef } from 'react';
import type { Story, StoryDefault } from '../stories/ladleTypes';
import { ToolCallList } from './ToolCallList';

export default { title: 'Transcript' } satisfies StoryDefault;

const STORE = '/nix/store';
const links = (count: number): string[] =>
  Array.from({ length: count }, (_, index) => `${STORE}/${String.fromCharCode(97 + index)}${index}-skill/SKILL.md`);

function grant(id: string, folder: string, linked: string[]): ChatToolCall {
  return {
    id,
    name: 'request_directory',
    status: 'done',
    input: { path: folder, reason: 'Read the installed skills', outcome: { status: 'granted', linked } },
    preview: grantedResultText(folder, linked),
  };
}

const STATES: ReadonlyArray<[string, ChatToolCall]> = [
  ['No links', grant('a', '~/dev/app', [])],
  ['One link', grant('b', '~/.claude/skills', links(1))],
  ['Two links', grant('c', '~/.claude/skills', links(2))],
  ['Three links', grant('d', '~/.claude/skills', links(3))],
  ['Five links', grant('e', '~/.claude/skills', links(5))],
];

function Rows({ width, expanded = false }: { width: number; expanded?: boolean }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!expanded) return;
    ref.current?.querySelectorAll('summary').forEach(summary => summary.click());
    // The output clips at a fixed height; open it so the whole list is shown.
    const timer = setTimeout(() => {
      ref.current
        ?.querySelectorAll('button')
        .forEach(button => button.textContent?.includes('Expand') && button.click());
    }, 300);
    return () => clearTimeout(timer);
  }, [expanded]);
  return (
    <Stack ref={ref} spacing={2} sx={{ width, maxWidth: '100%' }}>
      {(expanded ? STATES.slice(-1) : STATES).map(([label, call]) => (
        <Box key={call.id}>
          <Typography level="body-xs" textColor="text.tertiary">
            {label}
          </Typography>
          <ToolCallList calls={[call]} onRespond={() => {}} />
        </Box>
      ))}
    </Stack>
  );
}

export const GrantRowDesktop: Story = () => <Rows width={820} />;
export const GrantRowNarrow: Story = () => <Rows width={340} />;
export const GrantRowExpandedDesktop: Story = () => <Rows width={820} expanded />;
export const GrantRowExpandedNarrow: Story = () => <Rows width={340} expanded />;
