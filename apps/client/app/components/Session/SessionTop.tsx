import { useSessions } from '@client/app/contexts/SessionsContext';
import { Box } from '@mui/joy';
import Grid from '@mui/joy/Grid';
import React, { useCallback, useState } from 'react';
import { useSearch } from '@tanstack/react-router';
import { useGetProject } from '@client/app/hooks/data/projects';
import { useGetSession } from '@client/app/hooks/data/sessions';
import Breadcrumbs from '../common/Breadcrumbs';
import { useNotebookSearch } from '@client/app/contexts/NotebookSearchContext';
import SessionOwnerBadge from './SessionOwnerBadge';
import DataLakeToggle from '@client/app/components/datalake/DataLakeToggle';
import BackgroundAgentBadge from './AgentExecution/BackgroundAgentBadge';
import { useQueryClient, type InfiniteData } from '@tanstack/react-query';
import type { IChatHistoryItemDocument } from '@bike4mind/common';
import { useCopyToClipboard } from '@client/app/hooks/useCopyToClipboard';
import { convertSessionToMarkdown } from '@client/app/utils/sessionMarkdownExport';
import { SessionHandoffButton } from './SessionHandoff';
import TemporaryChatToggle from './TemporaryChatToggle';
import ChatSettingsMenu from './ChatSettingsMenu';
import TemporaryChatMarker from './TemporaryChatMarker';
import { isUserTemporaryChat } from './TemporaryChatPill';

type SessionTopProps = {
  listClosed?: boolean;
  onChatWidthToggle?: (isFullWidth: boolean) => void;
};

const SessionTop: React.FC<SessionTopProps> = ({ onChatWidthToggle }) => {
  const { currentSession, currentSessionId } = useSessions();
  const temporaryChat = isUserTemporaryChat(currentSession);
  const { data: cachedSession } = useGetSession(currentSessionId ?? null);
  const { projectId } = useSearch({ strict: false }) as { projectId?: string };
  const { data: project } = useGetProject(projectId as string);
  const { showPinnedOnly, setShowPinnedOnly } = useNotebookSearch();
  const [isFullWidth, setIsFullWidth] = useState(false);
  const queryClient = useQueryClient();
  const { handleCopyToClipboard } = useCopyToClipboard({ showToast: true });

  const handleCopyMarkdown = useCallback(() => {
    if (!currentSessionId) return;
    const queryData = queryClient.getQueryData<InfiniteData<{ data: IChatHistoryItemDocument[] }>>([
      'quests',
      'session',
      currentSessionId,
    ]);
    if (!queryData?.pages) return;
    const quests = queryData.pages.flatMap(p => p.data).reverse();
    if (!quests.length) return;
    const markdown = convertSessionToMarkdown(quests);
    if (!markdown.trim()) return;
    handleCopyToClipboard(markdown);
  }, [currentSessionId, queryClient, handleCopyToClipboard]);

  const handleWidthChange = (fullWidth: boolean) => {
    setIsFullWidth(fullWidth);
    onChatWidthToggle?.(fullWidth);
  };

  return (
    <>
      <Grid
        container
        spacing={0}
        data-testid="session-top-row"
        sx={_theme => ({
          display: 'flex',
          width: '100%',
          // The row's height must not depend on what it holds: DataLakeToggle mounts only after the
          // authed admin settings load (or never, when EnableDataLakes is off), and the new-chat
          // splash below would move by its 32px either way. 32px = the pill and the icon buttons.
          minHeight: 32,
          justifyContent: 'space-between',
          alignItems: 'center',
          flexDirection: 'row',
          // A temporary chat centres its pill: equal side tracks keep it on the row's centre, and when the
          // row is tight they grow to their content, so the pill moves aside instead of covering a control.
          ...(temporaryChat && { display: 'grid', gridTemplateColumns: '1fr auto 1fr', columnGap: 2 }),
          paddingRight: '0px',
          color: 'chatbox.topbarText',
          zIndex: 10000,
        })}
      >
        <Box sx={{ display: 'flex', alignItems: 'center', gap: 2 }}>
          <DataLakeToggle />
          {project && (
            <Breadcrumbs
              items={[
                { name: 'Projects', href: '/projects' },
                { name: project.name, href: `/projects/${project.id}` },
                { name: cachedSession?.name || currentSession?.name || 'New Chat' },
              ]}
            />
          )}
          {currentSession && <SessionOwnerBadge session={currentSession} variant="full" />}
        </Box>
        {temporaryChat && <TemporaryChatMarker reportAnchor />}
        {/* Opposite the Data Lakes pill on a new chat; it renders nothing where the choice cannot apply. */}
        {!currentSessionId && <TemporaryChatToggle />}
        {!!currentSession && (
          <Box
            sx={{
              display: { xs: 'none', sm: 'flex' },
              alignItems: 'center',
              justifySelf: 'end',
              gap: 1.5,
            }}
          >
            {/* Background subagent indicator — hidden when count is 0, so this
                slot collapses cleanly for the typical non-orchestration session. */}
            <BackgroundAgentBadge sessionId={currentSessionId} />
            {currentSessionId && <SessionHandoffButton key={currentSessionId} sessionId={currentSessionId} />}
            <ChatSettingsMenu
              onCopyMarkdown={handleCopyMarkdown}
              showPinnedOnly={showPinnedOnly}
              onShowPinnedOnlyChange={setShowPinnedOnly}
              fullWidth={isFullWidth}
              onFullWidthChange={handleWidthChange}
            />
          </Box>
        )}
      </Grid>
    </>
  );
};

export default SessionTop;
