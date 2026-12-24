import { useId, useState, type ReactNode } from 'react';
import Box from '@mui/joy/Box';
import Button from '@mui/joy/Button';
import CircularProgress from '@mui/joy/CircularProgress';
import List from '@mui/joy/List';
import ListDivider from '@mui/joy/ListDivider';
import Stack from '@mui/joy/Stack';
import Typography from '@mui/joy/Typography';
import type { LocalMessageSearchResult } from '@shared/history';
import type { IndexingProgress } from './localHistory';
import { MessageResultRow } from './MessageResultRow';

const FIRST_PAGE = 5;
const NEXT_PAGE = 10;
const MAX_SHOWN = 30;

const LIST_SX = { '--ListItem-radius': '6px', '--List-padding': '0px', gap: 0.25 };
const DIVIDER_SX = { mx: 1, my: 1 };

/** The next count after a "Show more": 5, then 15, then 30. */
export function nextShown(shown: number): number {
  return shown < FIRST_PAGE + NEXT_PAGE ? FIRST_PAGE + NEXT_PAGE : MAX_SHOWN;
}

/** The first `limit` message hits, minus chats already listed as a title match. */
export function visibleMessageHits(
  messages: readonly LocalMessageSearchResult[],
  listedIds: ReadonlySet<string>,
  limit: number = MAX_SHOWN
): LocalMessageSearchResult[] {
  const seen = new Set(listedIds);
  const hits: LocalMessageSearchResult[] = [];
  for (const result of messages) {
    if (seen.has(result.sessionId)) continue;
    seen.add(result.sessionId);
    hits.push(result);
    if (hits.length === limit) break;
  }
  return hits;
}

function Label({ id, children }: { id: string; children: ReactNode }) {
  // Matches SessionList's SectionLabel.
  return (
    <Typography id={id} level="body-xs" textColor="text.tertiary" sx={{ px: 1, pt: 1, pb: 0.25, fontWeight: 'lg' }}>
      {children}
    </Typography>
  );
}

function ResultSection({
  label,
  results,
  onSelect,
  testId,
}: {
  label: string;
  results: readonly LocalMessageSearchResult[];
  onSelect: (sessionId: string) => void;
  testId: string;
}) {
  const labelId = useId();
  const [shown, setShown] = useState(FIRST_PAGE);
  return (
    <Box data-testid={testId}>
      <Label id={labelId}>{label}</Label>
      <List size="sm" sx={LIST_SX} aria-labelledby={labelId}>
        {results.slice(0, shown).map(result => (
          <MessageResultRow key={result.id} result={result} onSelect={onSelect} testId={`${testId}-row`} />
        ))}
      </List>
      {results.length > shown && shown < MAX_SHOWN && (
        <Button
          size="sm"
          variant="plain"
          color="neutral"
          onClick={() => setShown(nextShown)}
          sx={{ ml: 0.5, fontWeight: 'md' }}
          data-testid={`${testId}-show-more`}
        >
          Show more
        </Button>
      )}
    </Box>
  );
}

function HintLine({
  text,
  action,
  onAction,
  testId,
}: {
  text: string;
  action: string;
  onAction: () => void;
  testId: string;
}) {
  return (
    <Stack direction="row" spacing={1} sx={{ px: 1, py: 0.5, alignItems: 'center' }} data-testid={testId}>
      <Typography level="body-xs" textColor="text.tertiary" sx={{ flex: 1 }}>
        {text}
      </Typography>
      <Button size="sm" variant="plain" onClick={onAction} data-testid={`${testId}-btn`}>
        {action}
      </Button>
    </Stack>
  );
}

/**
 * What the sidebar search found inside messages and visited pages, below the title matches.
 * `messages` arrives already de-duplicated against them (see visibleMessageHits).
 */
export function MessageResultsSections({
  query,
  messages,
  pages,
  titlesShown,
  settled,
  messagesSearched,
  indexing,
  onSelect,
  onOpenMessageResult,
  onTurnOnMessageSearch,
  onDismissNudge,
  messageSearchError,
  onTurnOnWebSync,
}: {
  query: string;
  messages: readonly LocalMessageSearchResult[];
  pages: readonly LocalMessageSearchResult[];
  /** Whether title matches sit above; a divider separates these sections from them. */
  titlesShown: boolean;
  /** Whether results for `query` arrived without error; until then nothing is reported as unmatched. */
  settled: boolean;
  /** Whether message text was searched too, so the no-match line names only what was searched. */
  messagesSearched: boolean;
  indexing: IndexingProgress | null;
  onSelect: (sessionId: string) => void;
  /** Opens a message hit with the chat's find bar filled with `query`; falls back to onSelect. */
  onOpenMessageResult?: (sessionId: string, query: string) => void;
  /** Set while the user has never chosen and message search is off: offers it once. */
  onTurnOnMessageSearch?: () => void;
  onDismissNudge?: () => void;
  /** The nudge's own setMessageSearch failure, shown below it while the nudge is up. */
  messageSearchError?: string | null;
  /** Set in Chat while signed in with web sync off: web chats are not in this index. */
  onTurnOnWebSync?: () => void;
}) {
  const nothing = settled && !titlesShown && messages.length === 0 && pages.length === 0;
  return (
    <>
      {messages.length > 0 && (
        <>
          {titlesShown && <ListDivider role="separator" sx={DIVIDER_SX} data-testid="message-results-divider" />}
          <ResultSection
            label="In messages"
            results={messages}
            onSelect={onOpenMessageResult ? sessionId => onOpenMessageResult(sessionId, query) : onSelect}
            testId="message-results"
          />
        </>
      )}
      {pages.length > 0 && (
        <>
          {(titlesShown || messages.length > 0) && <ListDivider role="separator" sx={DIVIDER_SX} />}
          <ResultSection label="Pages visited" results={pages} onSelect={onSelect} testId="page-results" />
        </>
      )}
      {indexing && (
        <Stack
          direction="row"
          spacing={1}
          role="status"
          sx={{ px: 1, py: 0.5, alignItems: 'center' }}
          data-testid="message-results-indexing"
        >
          <CircularProgress
            size="sm"
            sx={{
              '--CircularProgress-size': '14px',
              '--CircularProgress-trackThickness': '2px',
              '--CircularProgress-progressThickness': '2px',
            }}
          />
          <Typography level="body-xs" textColor="text.tertiary">
            Indexing messages: {indexing.done.toLocaleString()} of {indexing.total.toLocaleString()} chats
          </Typography>
        </Stack>
      )}
      {nothing && (
        <Typography
          level="body-xs"
          textColor="text.tertiary"
          role="status"
          sx={{ px: 1 }}
          data-testid="message-results-no-match"
        >
          {messagesSearched ? 'No chats or messages match' : 'No chats match'} &quot;{query}&quot;.
        </Typography>
      )}
      {onTurnOnMessageSearch && (
        <>
          <Stack
            direction="row"
            spacing={0.5}
            sx={{ px: 1, py: 0.5, alignItems: 'center' }}
            data-testid="message-search-nudge"
          >
            <Typography level="body-xs" textColor="text.tertiary" sx={{ flex: 1 }}>
              Search inside messages too?
            </Typography>
            <Button size="sm" variant="plain" onClick={onTurnOnMessageSearch} data-testid="message-search-nudge-btn">
              Turn on
            </Button>
            {onDismissNudge && (
              <Button
                size="sm"
                variant="plain"
                color="neutral"
                onClick={onDismissNudge}
                data-testid="message-search-nudge-dismiss-btn"
              >
                Not now
              </Button>
            )}
          </Stack>
          {messageSearchError && (
            <Typography
              level="body-xs"
              color="danger"
              role="alert"
              sx={{ px: 1 }}
              data-testid="message-search-nudge-error"
            >
              {messageSearchError}
            </Typography>
          )}
        </>
      )}
      {onTurnOnWebSync && (
        <HintLine
          text="Web chats aren't on this device."
          action="Turn on web sync"
          onAction={onTurnOnWebSync}
          testId="message-search-sync-hint"
        />
      )}
    </>
  );
}
