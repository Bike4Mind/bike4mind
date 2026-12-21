import Box from '@mui/joy/Box';
import Stack from '@mui/joy/Stack';
import Typography from '@mui/joy/Typography';
import type { ChatToolCall } from '@shared/chat';
import type { Story, StoryDefault } from '../stories/ladleTypes';
import { ToolCallList } from './ToolCallList';

export default { title: 'Transcript' } satisfies StoryDefault;

function refused(id: string, hosts: string[]): ChatToolCall {
  return {
    id,
    name: 'bash_execute',
    // A refused call runs again outside the sandbox (design 4.9), so its row shows that run's result.
    status: 'done',
    input: { command: `curl -sI https://${hosts[0]}/` },
    preview: 'HTTP/2 200',
    refusedHosts: hosts,
  };
}

const STATES: ReadonlyArray<[string, ChatToolCall]> = [
  ['One refused host', refused('a', ['cdn.example.com'])],
  ['An internationalized name', refused('b', ['xn--bcher-kva.example'])],
  ['Two refused hosts', refused('c', ['cdn.example.com', 'files.example.org'])],
];

// Ladle has no main process: the action resolves here as main would after adding the host.
if (typeof window !== 'undefined') {
  const b4m = ((window as unknown as { b4m?: { chat?: object } }).b4m ??= {});
  b4m.chat = { ...b4m.chat, allowRefusedHost: () => new Promise(resolve => setTimeout(() => resolve({}), 400)) };
}

export const RefusedHost: Story = () => (
  <Stack spacing={2} sx={{ width: 640, maxWidth: '100%' }}>
    {STATES.map(([label, call]) => (
      <Box key={call.id}>
        <Typography level="body-xs" textColor="text.tertiary">
          {label}
        </Typography>
        <ToolCallList calls={[call]} onRespond={() => {}} allowHostsIn="story" />
      </Box>
    ))}
  </Stack>
);
