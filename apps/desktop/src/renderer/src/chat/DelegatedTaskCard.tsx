import { useId, useState } from 'react';
import Box from '@mui/joy/Box';
import Button from '@mui/joy/Button';
import Link from '@mui/joy/Link';
import Sheet from '@mui/joy/Sheet';
import Stack from '@mui/joy/Stack';
import Typography from '@mui/joy/Typography';
import type { ChatMessage } from '@shared/chat';
import { delegatedTaskParts } from '@shared/taskPreamble';
import { CopyMessageButton } from './CopyMessageButton';
import { ChevronIcon } from './icons';
import { MentionedText } from './SessionLink';
import { useRevealFindTarget } from './ThreadFindContext';
import { delegatedContextScope, messageScope } from './threadFind';

const PREVIEW_LINES = 6;
const PREVIEW_LENGTH = 360;
const briefTextSx = { whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' } as const;

export function DelegatedTaskCard({ message }: { message: ChatMessage }) {
  const headingId = useId();
  const taskId = useId();
  const contextId = useId();
  const { task, context } = delegatedTaskParts(message);
  const preview = task.split('\n').slice(0, PREVIEW_LINES).join('\n').slice(0, PREVIEW_LENGTH).trimEnd();
  const long = preview.length < task.length;
  const [taskOpen, setTaskOpen] = useState(false);
  const [contextOpen, setContextOpen] = useState(false);
  const contextScope = delegatedContextScope(message.id);

  useRevealFindTarget(
    target => target.messageId === message.id,
    target => {
      if (target.scope === contextScope) setContextOpen(true);
      else setTaskOpen(true);
    }
  );

  return (
    <Sheet
      component="section"
      aria-labelledby={headingId}
      variant="outlined"
      sx={{ minWidth: 0, borderRadius: 'md', bgcolor: 'transparent', borderColor: 'divider' }}
      data-testid="delegated-task-card"
    >
      <Stack spacing={0.75} sx={{ px: 2, py: 1.5 }}>
        <Stack direction="row" alignItems="center" justifyContent="space-between" spacing={1}>
          <Typography component="h2" id={headingId} level="title-sm">
            Delegated task
          </Typography>
          <CopyMessageButton text={message.content} label="Copy full brief" testId="delegated-task-copy-btn" />
        </Stack>
        <Typography id={taskId} level="body-sm" sx={briefTextSx} data-find-scope={messageScope(message.id)}>
          <MentionedText text={long && !taskOpen ? `${preview}\u2026` : task} />
        </Typography>
        {long && (
          <Link
            component="button"
            level="body-xs"
            aria-controls={taskId}
            aria-expanded={taskOpen}
            onClick={() => setTaskOpen(open => !open)}
            sx={{ alignSelf: 'flex-start' }}
          >
            {taskOpen ? 'Show less' : 'Show full task'}
          </Link>
        )}
      </Stack>
      {context && (
        <Box sx={{ borderTop: '1px solid', borderColor: 'divider' }}>
          <Button
            type="button"
            size="sm"
            variant="plain"
            color="neutral"
            startDecorator={<ChevronIcon open={contextOpen} />}
            aria-controls={contextId}
            aria-expanded={contextOpen}
            onClick={() => setContextOpen(open => !open)}
            sx={{ width: '100%', justifyContent: 'flex-start', px: 2 }}
          >
            Context
          </Button>
          <Typography
            id={contextId}
            hidden={!contextOpen}
            level="body-sm"
            sx={{ ...briefTextSx, px: 2, pb: 1.5, '&[hidden]': { display: 'none' } }}
            data-find-scope={contextScope}
          >
            {contextOpen && <MentionedText text={context} />}
          </Typography>
        </Box>
      )}
    </Sheet>
  );
}
