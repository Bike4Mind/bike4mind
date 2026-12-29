import React, { useState, useEffect, useLayoutEffect, useRef } from 'react';
import { Box, Text, Static, useInput, measureElement, type DOMElement } from 'ink';
import { StatusBar } from './StatusBar';
import { InputPrompt, type SubmitOptions } from './InputPrompt';
import { AgentThinking } from './AgentThinking';
import { BackgroundAgentStatus } from './BackgroundAgentStatus';
import { BackgroundShellStatus } from './BackgroundShellStatus';
import { PlanBlock, MAX_PLAN_ROWS, expandedPlanRows } from './PlanBlock';
import { CompletedGroupNotification } from './CompletedGroupNotification';
import { PermissionPrompt } from './PermissionPrompt';
import type { PermissionResponse } from './PermissionPrompt';
import { UserQuestionPrompt } from './UserQuestionPrompt';
import type { UserQuestionResponse } from '@bike4mind/services/llm';
import { ReviewGatePrompt } from './ReviewGatePrompt';
import { ExitHandoffPrompt } from './ExitHandoffPrompt';
import { ConfigEditor } from './ConfigEditor';
import { McpViewer } from './McpViewer';
import { MessageItem } from './MessageItem';
import { useCliStore, selectLiveSubagentTokens, selectLiveSubagentCredits } from '../store';
import { useShallow } from 'zustand/react/shallow';
import type { CliConfig } from '../storage';
import type { PluginDescriptor } from '../plugins/PluginStore';
import { ChatModels, type ModelInfo } from '@bike4mind/common';
import type { McpManager } from '../utils/mcpAdapter';
import { processFileReferences, hasFileReferences } from '../utils/processFileReferences.js';
import type { CommandDefinition } from '../config/commands.js';
import { useStdoutDimensions } from '../hooks/useStdoutDimensions.js';
import { FullscreenHistory } from './FullscreenHistory.js';
import { useFullscreenOutput } from './FullscreenOutput.js';
/**
 * Live-frame rows reserved for everything outside the step trace and any open
 * prompt: the thinking line and its margin, the bordered input box and the
 * status bar come to six, and the rest is headroom for the background
 * agent/shell status blocks.
 *
 * Known limits: open prompts are the larger headroom risk. A prompt is
 * measured after layout (see `promptRows` in App), so when one grows in place -
 * a UserQuestionPrompt moving to a taller question, a review-gate note - the
 * frame that grows it is painted before the re-measure lands, and only this
 * headroom plus the two rows the hidden thinking line frees absorb it. A prompt
 * taller than the viewport on its own still overflows; the permission preview is
 * deliberately not truncated, since it is what the user approves. The background
 * agent/shell status blocks render nothing when idle.
 */
const LIVE_CHROME_ROWS = 10;

/** Shown under the queued-message rows; mirrors the routing in handleSubmit and the ESC handler in index.tsx. */
const QUEUE_HINT = 'Enter steers this turn \u00B7 Tab queues for next turn \u00B7 Esc cancels and restores to input';
const PEER_QUEUE_HINT = 'Enter and Tab queue your next turn \u00B7 Peer work does not receive your input';

interface AppProps {
  fullscreen?: boolean;
  onMessage: (message: string) => Promise<void>;
  onBackgroundCompletion?: () => Promise<void>; // Silent handler for background agent results
  onCommand: (command: string, args: string[]) => Promise<void>;
  onBashCommand: (command: string) => void;
  onPermissionResponse: (response: PermissionResponse, promptId: string) => void;
  onUserQuestionResponse: (response: UserQuestionResponse, promptId: string) => void;
  onReviewGateResponse: (response: { decision: 'approved' | 'rejected'; note?: string }, promptId: string) => void;
  onImageDetected?: (imageData: Buffer) => Promise<string>;
  commandHistory?: string[];
  onHistoryEntry?: (entry: string) => void;
  commands?: CommandDefinition[]; // Merged built-in + custom commands
  config?: CliConfig;
  availableModels?: ModelInfo[];
  pluginDescriptors?: PluginDescriptor[];
  onSaveConfig?: (config: CliConfig) => Promise<void>;
  prefillInput?: string; // Pre-fill input (e.g., from rewind)
  onPrefillConsumed?: () => void; // Called after prefill is applied
  mcpManager?: McpManager; // MCP manager for server status
}

export function App({
  fullscreen = false,
  onMessage,
  onBackgroundCompletion,
  onCommand,
  onBashCommand,
  onPermissionResponse,
  onUserQuestionResponse,
  onReviewGateResponse,
  onImageDetected,
  commandHistory = [],
  onHistoryEntry,
  commands = [],
  config,
  availableModels = [],
  pluginDescriptors = [],
  onSaveConfig,
  prefillInput,
  onPrefillConsumed,
  mcpManager,
}: AppProps) {
  // Subscribe only to the specific fields needed, not the whole session, to avoid re-renders.
  const messages = useCliStore(useShallow(state => state.session?.messages || []));
  const pendingMessages = useCliStore(state => state.pendingMessages);
  const messageQueue = useCliStore(state => state.messageQueue);
  const currentModel = useCliStore(state => state.session?.model || ChatModels.CLAUDE_5_5_SONNET);
  const totalTokens = useCliStore(state => state.session?.metadata.totalTokens || 0);
  const totalCredits = useCliStore(state => state.session?.metadata.totalCredits);
  // Spawned-agent usage: completed runs (session metadata rollup) + currently-running ones (live map)
  const subagentTokens = useCliStore(
    state => (state.session?.metadata.subagentTokens || 0) + selectLiveSubagentTokens(state)
  );
  const subagentCost = useCliStore(
    state => (state.session?.metadata.subagentCost || 0) + selectLiveSubagentCredits(state)
  );
  const subagentActive = useCliStore(state => Object.keys(state.liveSubagentUsage).length > 0);
  const isThinking = useCliStore(state => state.isThinking);
  const permissionPrompt = useCliStore(state => state.permissionPrompt);
  const userQuestionPrompt = useCliStore(state => state.userQuestionPrompt);
  const reviewGatePrompt = useCliStore(state => state.reviewGatePrompt);
  const exitHandoffPrompt = useCliStore(state => state.exitHandoffPrompt);
  const setExitHandoffPrompt = useCliStore(state => state.setExitHandoffPrompt);
  const showConfigEditor = useCliStore(state => state.showConfigEditor);
  const setShowConfigEditor = useCliStore(state => state.setShowConfigEditor);
  const showMcpViewer = useCliStore(state => state.showMcpViewer);
  const setShowMcpViewer = useCliStore(state => state.setShowMcpViewer);
  const exitRequested = useCliStore(state => state.exitRequested);
  const setIsThinking = useCliStore(state => state.setIsThinking);
  const pendingBackgroundTrigger = useCliStore(state => state.pendingBackgroundTrigger);
  const turnInFlight = useCliStore(state => state.turnInFlight);
  const peerTurnActive = useCliStore(state => state.peerTurnActive);
  const setPendingBackgroundTrigger = useCliStore(state => state.setPendingBackgroundTrigger);

  // Auto-trigger agent when background tasks complete while idle
  useEffect(() => {
    if (pendingBackgroundTrigger && !isThinking && !turnInFlight && !peerTurnActive && onBackgroundCompletion) {
      // Clear the trigger immediately to prevent re-triggering
      setPendingBackgroundTrigger(false);
      // Trigger silent handler to process background results (no user message added)
      onBackgroundCompletion();
    }
  }, [
    pendingBackgroundTrigger,
    isThinking,
    turnInFlight,
    peerTurnActive,
    setPendingBackgroundTrigger,
    onBackgroundCompletion,
  ]);

  // Interaction mode cycle (normal -> auto-accept -> plan -> normal)
  const cycleInteractionMode = useCliStore(state => state.cycleInteractionMode);

  // Shift+Tab cycles the interaction mode (always active)
  useInput((_input, key) => {
    if (key.tab && key.shift) {
      cycleInteractionMode();
    }
  });

  // Bash mode state for border color
  const [isBashMode, setIsBashMode] = useState(false);

  // Agent thought visibility (default shown - user can hide via config)
  const showThoughts = config?.preferences.showThoughts ?? true;

  // Open prompts render on top of the live trace, so their height comes out of
  // its budget. A prompt has no height until Ink lays it out, and Ink paints on
  // the leading edge, so an unmeasured prompt reserves everything: the trace
  // drops out for that first frame rather than overflowing the viewport.
  const promptKey = [permissionPrompt, userQuestionPrompt, reviewGatePrompt, exitHandoffPrompt]
    .map(prompt => prompt?.id)
    .filter(Boolean)
    .join('|');
  const promptRef = useRef<DOMElement>(null);
  const [measuredPrompt, setMeasuredPrompt] = useState<{ key: string; rows: number } | null>(null);
  const [, setPromptInputTick] = useState(0);
  useLayoutEffect(() => {
    // No node while a full-screen view (config editor, MCP viewer) replaces the
    // live frame; recording 0 there would hand the trace its full budget on return.
    const node = promptRef.current;
    const next = promptKey && node ? { key: promptKey, rows: measureElement(node).height } : null;
    setMeasuredPrompt(prev => (prev?.key === next?.key && prev?.rows === next?.rows ? prev : next));
  });
  // Prompts change height from their own keypress state (next question, note
  // mode) without re-rendering App; re-render so the layout effect re-measures.
  useInput(() => setPromptInputTick(tick => tick + 1), { isActive: promptKey !== '' });
  const promptRows = promptKey === '' ? 0 : measuredPrompt?.key === promptKey ? measuredPrompt.rows : Infinity;

  // Terminal width - needed to pad queued-message rows so the background
  // color fills the entire row (same pattern as the sent user-prompt
  // highlight in MessageItem.tsx). Subscribes to resize so the live frame
  // repaints at the new width instead of keeping the stale startup width.
  const [terminalCols, terminalRows] = useStdoutDimensions();
  const fullscreenOutput = useFullscreenOutput();
  const historyMessages = React.useMemo(
    () =>
      fullscreenOutput
        ? [
            ...messages,
            {
              id: 'fullscreen-output',
              role: 'assistant' as const,
              content: 'Command output (most recent 64K characters)\n\n' + fullscreenOutput,
              timestamp: '',
            },
          ]
        : messages,
    [messages, fullscreenOutput]
  );
  const [browsingHistory, setBrowsingHistory] = useState(false);
  useInput(
    (input, key) => {
      if (key.ctrl && input === 'o') setBrowsingHistory(value => !value);
    },
    { isActive: fullscreen && !promptKey && !showConfigEditor && !showMcpViewer }
  );

  // Ink wipes and rebuilds scrollback on every frame taller than the viewport
  // (see liveStepWindow.ts), so the trace and streaming reply only get the rows
  // left over. On a terminal too short to have any left over they drop out
  // entirely - keeping scrollback usable matters more than a two-line trace.
  // One row per entry (multi-line entries show their first line) plus the hint.
  const queueRows = messageQueue.length > 0 ? messageQueue.length + 1 : 0;
  const budgetRows = Math.max(0, terminalRows - LIVE_CHROME_ROWS - queueRows - promptRows);
  // The expanded plan sits in the live column too: it gets at most half the leftover rows.
  const planActive = useCliStore(state => state.isThinking || state.turnInFlight);
  const plan = useCliStore(state => state.plan);
  const planMaxRows = Math.min(MAX_PLAN_ROWS, Math.floor(budgetRows / 2));
  const planRows = planActive ? expandedPlanRows(plan, planMaxRows) : 0;
  const liveRows = budgetRows - planRows;

  const handleSubmit = React.useCallback(
    async (input: string, options?: SubmitOptions) => {
      const trimmed = input.trim();
      if (!trimmed) return;

      // Handle commands (but not file paths like /Users/...)
      // Commands are single words after /, file paths have multiple path segments
      if (trimmed.startsWith('/') && !trimmed.match(/^\/[A-Z]/)) {
        const [command, ...args] = trimmed.slice(1).split(' ');
        await onCommand(command, args);
        return;
      }

      // Bare `exit`/`quit` (no slash) - quit the REPL, matching the
      // convention of node, python, psql, and redis-cli. Only an exact,
      // lone word triggers this; anything longer is a normal message so a
      // user can still ask the agent something like "how do I exit vim".
      if (trimmed === 'exit' || trimmed === 'quit') {
        await onCommand(trimmed, []);
        return;
      }

      // Process file references if present (do this before queueing so the
      // resolved file content is captured at submit time).
      let messageToSend = trimmed;
      if (hasFileReferences(trimmed)) {
        const processed = await processFileReferences(trimmed);
        messageToSend = processed.content;
        if (processed.errors.length > 0) {
          const errorBlock = processed.errors.map(e => `[Warning: ${e}]`).join('\n');
          messageToSend = `${messageToSend}\n\n${errorBlock}`;
        }
      }

      // Keep human input out of results automatically returned to a peer.
      // Busy without a turn (a custom command, background results) there is
      // nothing to steer, so the input waits as a follow-up.
      const store = useCliStore.getState();
      if (store.isThinking || store.turnInFlight || store.peerTurnActive) {
        const kind = options?.followUp || !store.turnInFlight || store.peerTurnActive ? 'followUp' : 'steer';
        store.enqueueMessage(messageToSend, kind, trimmed);
        return;
      }

      setIsThinking(true);
      try {
        // Agent steps are captured from result.steps after completion
        // No need to track during execution (prevents re-renders)
        await onMessage(messageToSend);
      } finally {
        setIsThinking(false);
      }
    },
    [onMessage, onCommand, setIsThinking]
  );

  return (
    <Box flexDirection="column" height="100%">
      {/* Config Editor - full screen takeover */}
      {showConfigEditor && config && onSaveConfig ? (
        <Box flexDirection="column" paddingX={1}>
          <ConfigEditor
            config={config}
            availableModels={availableModels}
            pluginDescriptors={pluginDescriptors}
            onSave={onSaveConfig}
            onClose={() => setShowConfigEditor(false)}
          />
        </Box>
      ) : showMcpViewer && config ? (
        /* MCP Viewer - full screen takeover */
        <Box flexDirection="column" paddingX={1}>
          <McpViewer config={config} mcpManager={mcpManager} onClose={() => setShowMcpViewer(false)} />
        </Box>
      ) : (
        <>
          {fullscreen && browsingHistory && !promptKey && (
            <FullscreenHistory messages={historyMessages} rows={terminalRows} columns={terminalCols} />
          )}
          {fullscreen && permissionPrompt && (
            <PermissionPrompt
              key={permissionPrompt.id}
              viewport={{ rows: terminalRows, columns: terminalCols }}
              toolName={permissionPrompt.toolName}
              args={permissionPrompt.args}
              preview={permissionPrompt.preview}
              canBeTrusted={permissionPrompt.canBeTrusted}
              sessionScope={permissionPrompt.sessionScope}
              isDenied={permissionPrompt.isDenied}
              kind={permissionPrompt.kind}
              onResponse={response => onPermissionResponse(response, permissionPrompt.id)}
            />
          )}
          <Box
            flexDirection="column"
            display={fullscreen && ((browsingHistory && !promptKey) || permissionPrompt) ? 'none' : 'flex'}
          >
            {/* HISTORY MESSAGES - rendered via <Static> so each message is
              written to terminal scrollback once and never re-rendered.
              The user gets native terminal mouse-wheel scrollback for
              free. Trade-off: Ink 7.0.1 has a known resize-render bug
              where widening the terminal can leave ghost frames in
              scrollback. Re-evaluate when upgrading Ink. */}
            {!fullscreen && (
              <Static items={messages}>
                {message => (
                  <Box key={message.id} flexDirection="column">
                    <MessageItem message={message} showThoughts={showThoughts} />
                  </Box>
                )}
              </Static>
            )}
            {fullscreen && (
              <Text dimColor wrap="truncate">
                Ctrl+O: history ({messages.length} messages{fullscreenOutput ? ', command output' : ''})
              </Text>
            )}
            {fullscreen && fullscreenOutput && (
              <Text wrap="truncate">
                {fullscreenOutput.trimEnd().slice(fullscreenOutput.trimEnd().lastIndexOf('\n') + 1)}
              </Text>
            )}

            <Box flexDirection="column">
              {/* PENDING MESSAGES - Dynamic rendering (updates in real-time) */}
              <Box flexDirection="column">
                {pendingMessages.map(message => (
                  <Box key={message.id} flexDirection="column">
                    <MessageItem message={message} showThoughts={showThoughts} liveRows={liveRows} />
                  </Box>
                ))}
              </Box>

              <Box ref={promptRef} flexDirection="column">
                {/* Permission Prompt - rendered alongside messages, not instead of them */}
                {/* Key forces React to unmount/remount when switching between queued prompts,
                  ensuring SelectInput re-initializes keyboard handling for each new prompt */}
                {permissionPrompt && !fullscreen && (
                  <Box key={permissionPrompt.id} flexDirection="column" paddingX={1}>
                    <PermissionPrompt
                      toolName={permissionPrompt.toolName}
                      args={permissionPrompt.args}
                      preview={permissionPrompt.preview}
                      canBeTrusted={permissionPrompt.canBeTrusted}
                      sessionScope={permissionPrompt.sessionScope}
                      isDenied={permissionPrompt.isDenied}
                      kind={permissionPrompt.kind}
                      // Capture the id at render time so the response carries the
                      // prompt it was rendered against - closes the tavern/Ink race
                      // where a buffered keypress for the active prompt could land
                      // after the tavern dequeued it and made the next prompt active.
                      onResponse={response => onPermissionResponse(response, permissionPrompt.id)}
                    />
                  </Box>
                )}

                {/* User question prompt */}
                {userQuestionPrompt && (
                  <Box key={userQuestionPrompt.id} flexDirection="column" paddingX={1}>
                    <UserQuestionPrompt
                      payload={userQuestionPrompt.payload}
                      onResponse={response => onUserQuestionResponse(response, userQuestionPrompt.id)}
                    />
                  </Box>
                )}

                {/* Review gate prompt */}
                {reviewGatePrompt && (
                  <Box key={reviewGatePrompt.id} flexDirection="column" paddingX={1}>
                    <ReviewGatePrompt
                      description={reviewGatePrompt.description}
                      options={reviewGatePrompt.options}
                      recommendation={reviewGatePrompt.recommendation}
                      onResponse={response => onReviewGateResponse(response, reviewGatePrompt.id)}
                    />
                  </Box>
                )}

                {/* Exit-time handoff prompt */}
                {exitHandoffPrompt && (
                  <Box key={exitHandoffPrompt.id} flexDirection="column" paddingX={1}>
                    <ExitHandoffPrompt
                      onResponse={generate => {
                        const target = exitHandoffPrompt;
                        setExitHandoffPrompt(null);
                        target.resolve(generate);
                      }}
                    />
                  </Box>
                )}
              </Box>

              {/* Agent thinking display - hidden when an interactive prompt is active */}
              {!permissionPrompt && !userQuestionPrompt && !reviewGatePrompt && !exitHandoffPrompt && <AgentThinking />}

              {/* write_todos plan: expanded during the turn, one line after */}
              <PlanBlock maxRows={planMaxRows} />

              {/* Background agent status */}
              <BackgroundAgentStatus />

              {/* Background shell session status (bash_execute run_in_background) */}
              <BackgroundShellStatus />

              {/* Completed group notifications - shown when all agents in a group finish */}
              <CompletedGroupNotification />

              {/* Exit warning */}
              {exitRequested && (
                <Box paddingX={1} marginBottom={1}>
                  <Text color="yellow" bold>
                    Press Ctrl+C again to exit
                  </Text>
                </Box>
              )}
            </Box>

            {/* FIXED INPUT AREA - stays at bottom, doesn't scroll */}
            <Box flexDirection="column" flexShrink={0}>
              {/* Queued user messages, shown above the input box while a turn
                runs. A steer leaves the list when it is injected into the
                running turn; follow-ups (and any undelivered steer) leave when
                the next turn starts. Gray bg + white text reads as "pending",
                distinct from the whiteBright bg of sent prompts; rows are
                padded to terminal width so the bg fills the row, matching the
                sent-prompt highlight in MessageItem.tsx. */}
              {messageQueue.length > 0 && (
                <Box flexDirection="column" paddingX={1} marginBottom={1}>
                  {messageQueue.map((queuedMessage, idx) => {
                    const label = queuedMessage.kind === 'followUp' ? '[next turn] ' : '';
                    const [firstLine, ...moreLines] = (queuedMessage.typed ?? queuedMessage.text).split('\n');
                    const rowText = `\u276F ${label}${firstLine}${moreLines.length > 0 ? ' ...' : ''}`;
                    const padded = rowText.length >= terminalCols - 2 ? rowText : rowText.padEnd(terminalCols - 2);
                    return (
                      <Text key={idx} backgroundColor="gray" color="white" wrap="truncate-end">
                        {padded}
                      </Text>
                    );
                  })}
                  <Text dimColor wrap="truncate-end">
                    {peerTurnActive ? PEER_QUEUE_HINT : QUEUE_HINT}
                  </Text>
                </Box>
              )}

              {/* Input prompt */}
              <Box
                borderStyle="single"
                borderColor={isBashMode ? 'yellow' : 'cyan'}
                borderTop
                borderBottom
                borderLeft={false}
                borderRight={false}
              >
                <InputPrompt
                  onSubmit={handleSubmit}
                  onBashCommand={onBashCommand}
                  onImageDetected={onImageDetected}
                  disabled={
                    (fullscreen && browsingHistory) ||
                    !!permissionPrompt ||
                    !!userQuestionPrompt ||
                    !!reviewGatePrompt ||
                    !!exitHandoffPrompt
                  }
                  history={commandHistory}
                  onHistoryEntry={onHistoryEntry}
                  commands={commands}
                  prefillInput={prefillInput}
                  onPrefillConsumed={onPrefillConsumed}
                  onBashModeChange={setIsBashMode}
                />
              </Box>
              {/* Status bar - below input prompt */}
              <StatusBar
                isBashMode={isBashMode}
                model={currentModel}
                tokenUsage={totalTokens}
                creditsUsage={totalCredits}
                subagentTokenUsage={subagentTokens}
                subagentCreditsUsage={subagentCost}
                subagentActive={subagentActive}
              />
            </Box>
          </Box>
        </>
      )}
    </Box>
  );
}
