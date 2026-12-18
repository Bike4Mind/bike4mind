import Chip from '@mui/joy/Chip';
import ListItem from '@mui/joy/ListItem';
import ListItemButton from '@mui/joy/ListItemButton';
import ListItemContent from '@mui/joy/ListItemContent';
import Stack from '@mui/joy/Stack';
import Typography from '@mui/joy/Typography';
import type { LocalMessageSearchResult } from '@shared/history';
import { formatChatDate } from './formatChatDate';
import { SnippetText } from './SnippetText';

export function MessageResultRow({
  result,
  onSelect,
  testId,
}: {
  result: LocalMessageSearchResult;
  onSelect: (sessionId: string) => void;
  testId: string;
}) {
  return (
    <ListItem>
      <ListItemButton
        onClick={() => onSelect(result.sessionId)}
        sx={{ minHeight: 44, borderRadius: 'sm', alignItems: 'flex-start', py: 0.5 }}
        data-testid={testId}
        data-session-id={result.sessionId}
      >
        <ListItemContent sx={{ minWidth: 0 }}>
          <Stack direction="row" spacing={1} sx={{ alignItems: 'baseline', minWidth: 0 }}>
            <Typography level="body-sm" noWrap sx={{ flex: 1, minWidth: 0 }}>
              {result.kind === 'page' && result.url ? result.title || result.url : result.title}
            </Typography>
            {result.archived && (
              <Chip size="sm" variant="soft" color="neutral" data-testid="message-result-archived">
                Archived
              </Chip>
            )}
            <Typography level="body-xs" textColor="text.tertiary" sx={{ flexShrink: 0 }}>
              {formatChatDate(result.capturedAt)}
            </Typography>
          </Stack>
          <Typography level="body-xs" textColor="text.tertiary" noWrap>
            <SnippetText snippet={result.snippet} />
          </Typography>
        </ListItemContent>
      </ListItemButton>
    </ListItem>
  );
}
