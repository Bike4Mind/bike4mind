import { memo, useMemo, type ReactNode } from 'react';
import Box from '@mui/joy/Box';
import Typography from '@mui/joy/Typography';
import { keyframes } from '@mui/system';
import type { CreationTool } from '@shared/chat';
import { blankChatSubline, blankChatSuggestions, type SuggestionCategory } from './blankChatSuggestions';
import { AskIcon, CloudIcon, ImageIcon, MusicIcon, PenIcon, SoundIcon, VideoIcon, VoiceIcon } from './icons';
import { EMPTY_STATE_ATTRIBUTE } from '../ambientGlow';
import { TemporaryChatIntro } from './TemporaryChatIntro';

const ICONS: Record<SuggestionCategory, () => ReactNode> = {
  image: ImageIcon,
  video: VideoIcon,
  voice: VoiceIcon,
  sound: SoundIcon,
  music: MusicIcon,
  write: PenIcon,
  ask: AskIcon,
};

const arrive = keyframes({ from: { opacity: 0, transform: 'translateY(6px)' }, to: { opacity: 1, transform: 'none' } });

export function BlankChatGreeting({ line, children }: { line: string; children?: ReactNode }) {
  return (
    <Box
      sx={{
        width: '100%',
        // A grid item of the thread's centering host: without this its min-content width wins and
        // a narrow window scrolls sideways instead of reflowing the cards.
        minWidth: 0,
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        textAlign: 'center',
        animation: `${arrive} 220ms ease-out both`,
        '@media (prefers-reduced-motion: reduce)': { animation: 'none' },
      }}
      {...{ [EMPTY_STATE_ATTRIBUTE]: true }}
    >
      <Typography level="h4" component="h2" sx={{ letterSpacing: '-0.01em' }} data-testid="chat-empty-greeting">
        What do you want to make?
      </Typography>
      <Typography level="body-sm" textColor="text.tertiary" sx={{ mt: 0.5 }} data-testid="chat-empty-subline">
        {line}
      </Typography>
      {children}
    </Box>
  );
}

/**
 * A new Chat conversation with nothing said in it yet: a greeting and a card per thing it can make.
 *
 * `tools` null means main has not answered yet, and only the greeting is drawn: guessing would
 * either show a card that then vanishes or hold one back that then pops in. Memoized and static -
 * the cards are derived from the session id and the tool list alone, so a streaming reply elsewhere
 * in the window never re-renders them.
 */
export const BlankChat = memo(function BlankChat({
  sessionId,
  tools,
  onPick,
  syncsWithWeb = false,
  temporary = false,
}: {
  sessionId: string;
  tools: readonly CreationTool[] | null;
  /** Fills the composer with the prompt. Never sends. */
  onPick: (prompt: string) => void;
  /** The first message starts (or is in) a chat synced with Bike4Mind web; see draftCanStartOnWeb. */
  syncsWithWeb?: boolean;
  /** Temporary chat is on: the intro replaces the greeting and the cards. */
  temporary?: boolean;
}) {
  const suggestions = useMemo(() => (tools ? blankChatSuggestions(tools, sessionId) : []), [tools, sessionId]);
  const line = useMemo(() => blankChatSubline(tools ?? []), [tools]);

  if (temporary) return <TemporaryChatIntro />;

  return (
    <BlankChatGreeting line={line}>
      <Box
        role="list"
        aria-label="Suggestions"
        sx={{
          mt: 2.5,
          width: '100%',
          maxWidth: 600,
          display: 'grid',
          gridTemplateColumns: 'repeat(auto-fit, minmax(min(170px, 100%), 1fr))',
          gap: 1,
        }}
        data-testid="chat-empty-suggestions"
      >
        {suggestions.map(suggestion => {
          const Icon = ICONS[suggestion.category];
          const media = suggestion.category !== 'write' && suggestion.category !== 'ask';
          return (
            <Box role="listitem" key={suggestion.category} sx={{ display: 'flex' }}>
              <Box
                component="button"
                type="button"
                onClick={() => onPick(suggestion.prompt)}
                aria-label={`${suggestion.label}: ${suggestion.prompt}`}
                data-testid="chat-empty-suggestion-btn"
                data-category={suggestion.category}
                sx={theme => ({
                  flex: 1,
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 0.5,
                  px: 1.25,
                  py: 1,
                  m: 0,
                  textAlign: 'left',
                  font: 'inherit',
                  color: 'inherit',
                  cursor: 'pointer',
                  borderRadius: 'sm',
                  border: '1px solid transparent',
                  bgcolor: 'background.level1',
                  transition: 'border-color 120ms, background-color 120ms',
                  '&:hover': { bgcolor: 'background.level2' },
                  [theme.focus.selector]: theme.focus.default,
                })}
              >
                <Box
                  sx={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: 0.75,
                    width: '100%',
                    color: media ? 'primary.plainColor' : 'text.secondary',
                  }}
                >
                  <Icon />
                  <Typography level="body-sm" fontWeight="md" textColor="text.primary" noWrap sx={{ minWidth: 0 }}>
                    {suggestion.label}
                  </Typography>
                </Box>
                <Typography
                  level="body-xs"
                  textColor="text.tertiary"
                  sx={{ display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical', overflow: 'hidden' }}
                  data-testid="chat-empty-suggestion-prompt"
                >
                  {suggestion.prompt}
                </Typography>
              </Box>
            </Box>
          );
        })}
      </Box>
      {syncsWithWeb && (
        <Typography
          level="body-xs"
          textColor="text.tertiary"
          startDecorator={<CloudIcon size={14} />}
          sx={{ mt: 2 }}
          data-testid="chat-empty-web-sync-note"
        >
          Syncs with Bike4Mind web
        </Typography>
      )}
    </BlankChatGreeting>
  );
});
