import { useEffect, useRef } from 'react';
import Box from '@mui/joy/Box';
import Button from '@mui/joy/Button';
import Chip from '@mui/joy/Chip';
import List from '@mui/joy/List';
import ListItemButton from '@mui/joy/ListItemButton';
import Sheet from '@mui/joy/Sheet';
import Stack from '@mui/joy/Stack';
import Typography from '@mui/joy/Typography';
import type { SkillSummary } from '@shared/skills';
import type { ComposerCommand } from './commands';
import { contentColumnSx } from './layout';
import { skillChipColor, skillSourceLabel } from './skillMenu';

/** Past this the menu scrolls rather than pushing the transcript off the top of the window. */
const MAX_HEIGHT = 280;

/**
 * The `/` menu above the composer.
 *
 * Deliberately not a Joy `Menu`: a menu steals focus, and the whole point here is that the
 * textarea keeps it - the user carries on typing to filter, and arrow keys move a highlight in a
 * list they are not focused on. So this is a plain listbox the composer drives, and the only
 * pointer interaction is clicking a row.
 *
 * Every row says where it came from. A project skill is instruction text that arrived with a
 * clone, and "it looked like one of mine" is exactly the confusion the label exists to prevent.
 * Commands lead the list and say `command`: they are the app's own actions and never reach the
 * model, which is the distinction that matters most on a menu where every row looks alike.
 */
export function SkillPicker({
  commands = [],
  skills,
  installedCount = skills.length,
  query = '',
  activeIndex,
  untrustedProject,
  skillsUnavailable = false,
  onPickCommand,
  onPick,
  onTrustProject,
  onBrowseMarket,
}: {
  /** The app's own `/` actions, drawn above the skills. See commands.ts. */
  commands?: readonly ComposerCommand[];
  skills: readonly SkillSummary[];
  /** Every skill this conversation can run, before the filter: tells "none installed" from "none match". */
  installedCount?: number;
  /** What follows the slash. */
  query?: string;
  /** Indexes COMMANDS THEN SKILLS, as one list - which is what the arrow keys walk. */
  activeIndex: number;
  /** The bound project whose skills are being withheld, if any. See SkillsState. */
  untrustedProject: string | null;
  /** The session's host cannot list its skills, so the empty state says that instead of "none found". */
  skillsUnavailable?: boolean;
  onPickCommand?: (command: ComposerCommand) => void;
  onPick: (skill: SkillSummary) => void;
  onTrustProject: () => void;
  /** Offered when there are no skills, so an empty menu points somewhere. */
  onBrowseMarket?: () => void;
}) {
  const activeRef = useRef<HTMLDivElement | null>(null);

  // Arrow keys arrive at the textarea, so nothing scrolls the highlight into view on its own.
  useEffect(() => {
    activeRef.current?.scrollIntoView({ block: 'nearest' });
  }, [activeIndex]);

  if (skills.length === 0 && commands.length === 0 && !untrustedProject) {
    return (
      <Box sx={{ ...contentColumnSx, pt: 1 }}>
        <Sheet variant="outlined" sx={{ borderRadius: 'md', px: 2, py: 1.25 }} data-testid="skill-picker">
          <EmptySkillsMessage installedCount={installedCount} query={query} unavailable={skillsUnavailable} />
          {onBrowseMarket && <BrowseMarketLink onBrowse={onBrowseMarket} />}
        </Sheet>
      </Box>
    );
  }

  return (
    <Box sx={{ ...contentColumnSx, pt: 1 }}>
      <Sheet
        variant="outlined"
        sx={{ borderRadius: 'md', maxHeight: MAX_HEIGHT, overflowY: 'auto' }}
        data-testid="skill-picker"
      >
        {untrustedProject && (
          <Stack
            direction="row"
            spacing={1}
            alignItems="center"
            sx={{ px: 1.5, py: 1, borderBottom: skills.length > 0 ? '1px solid' : 'none', borderColor: 'divider' }}
            data-testid="skill-picker-trust"
          >
            <Box sx={{ flex: 1, minWidth: 0 }}>
              <Typography level="body-xs" textColor="text.secondary">
                This project ships its own skills. They run instructions written by whoever wrote the repository.
              </Typography>
              <Typography level="body-xs" textColor="text.tertiary" noWrap title={untrustedProject}>
                {untrustedProject}
              </Typography>
            </Box>
            <Button size="sm" variant="soft" color="warning" onClick={onTrustProject} data-testid="skill-trust-btn">
              Trust
            </Button>
          </Stack>
        )}

        {skills.length === 0 && (commands.length === 0 || skillsUnavailable) && (
          <Box sx={{ px: 1.5, py: 1 }}>
            <EmptySkillsMessage installedCount={installedCount} query={query} unavailable={skillsUnavailable} />
          </Box>
        )}

        <List size="sm" sx={{ '--ListItem-paddingY': '6px' }}>
          {commands.map((command, index) => (
            <ListItemButton
              key={`command:${command.name}`}
              ref={index === activeIndex ? activeRef : undefined}
              selected={index === activeIndex}
              onMouseDown={event => {
                event.preventDefault();
                onPickCommand?.(command);
              }}
              data-testid="command-picker-option"
              data-command-name={command.name}
            >
              <Box sx={{ minWidth: 0, flex: 1 }}>
                <Stack direction="row" spacing={0.75} alignItems="baseline" sx={{ minWidth: 0 }}>
                  <Typography level="title-sm" noWrap>
                    /{command.name}
                  </Typography>
                  {command.argumentHint && (
                    <Typography level="body-xs" textColor="text.tertiary" noWrap>
                      {command.argumentHint}
                    </Typography>
                  )}
                  <Box sx={{ flex: 1 }} />
                  <Chip size="sm" variant="soft" color="primary">
                    command
                  </Chip>
                </Stack>
                <Typography level="body-xs" textColor="text.tertiary" noWrap>
                  {command.description}
                </Typography>
              </Box>
            </ListItemButton>
          ))}

          {skills.map((skill, index) => (
            <ListItemButton
              key={`${skill.source}:${skill.name}`}
              ref={commands.length + index === activeIndex ? activeRef : undefined}
              selected={commands.length + index === activeIndex}
              // Mouse down, not click: a click fires after the textarea has already lost focus,
              // and the caret position the insertion needs would be gone with it.
              onMouseDown={event => {
                event.preventDefault();
                onPick(skill);
              }}
              data-testid="skill-picker-option"
            >
              <Box sx={{ minWidth: 0, flex: 1 }}>
                <Stack direction="row" spacing={0.75} alignItems="baseline" sx={{ minWidth: 0 }}>
                  <Typography level="title-sm" noWrap>
                    /{skill.name}
                  </Typography>
                  {skill.argumentHint && (
                    <Typography level="body-xs" textColor="text.tertiary" noWrap>
                      {skill.argumentHint}
                    </Typography>
                  )}
                  <Box sx={{ flex: 1 }} />
                  <Chip
                    size="sm"
                    variant="soft"
                    color={skillChipColor(skill.source)}
                    title={skill.filePath}
                    data-testid="skill-picker-chip"
                  >
                    {skillSourceLabel(skill.source)}
                  </Chip>
                </Stack>
                <Typography level="body-xs" textColor="text.tertiary" noWrap>
                  {skill.description}
                </Typography>
              </Box>
            </ListItemButton>
          ))}
        </List>
        {skills.length === 0 && onBrowseMarket && (
          <Box sx={{ px: 1.5, pb: 1 }}>
            <BrowseMarketLink onBrowse={onBrowseMarket} />
          </Box>
        )}
      </Sheet>
    </Box>
  );
}

function EmptySkillsMessage({
  installedCount,
  query,
  unavailable,
}: {
  installedCount: number;
  query: string;
  unavailable: boolean;
}) {
  if (unavailable) {
    return (
      <Typography level="body-xs" textColor="text.tertiary" data-testid="skill-picker-unavailable-text">
        Skills aren't available on this host. Update the host to list its skills here.
      </Typography>
    );
  }
  return installedCount > 0 ? (
    <Typography level="body-xs" textColor="text.tertiary" data-testid="skill-picker-no-match-text">
      No skills match /{query}.
    </Typography>
  ) : (
    <Typography level="body-xs" textColor="text.tertiary" data-testid="skill-picker-empty-text">
      No skills found. Put one in ~/.claude/skills/&lt;name&gt;/SKILL.md and type / again.
    </Typography>
  );
}

function BrowseMarketLink({ onBrowse }: { onBrowse: () => void }) {
  return (
    <Button
      size="sm"
      variant="plain"
      sx={{ px: 0, mt: 0.5 }}
      // Mouse down, for the same reason as the rows: the textarea keeps focus until it is acted on.
      onMouseDown={event => {
        event.preventDefault();
        onBrowse();
      }}
      data-testid="skill-picker-market-btn"
    >
      Browse the Skill Market
    </Button>
  );
}
