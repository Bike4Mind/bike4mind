import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { resolve } from 'path';

// Regression guard: the composer's blocked-send gate (sendBlockedReason) must apply to
// ReplyChoiceButtons' picks but never to programmatic callers like InteractiveChessBoard, which
// share the same registered sendPrompt (see sendPromptViaComposer.test.ts for the gate's own
// behavior, and InteractiveChessBoard.test.tsx for the chess-side revert). A full SessionBottom
// render requires a large web of context providers that adds little signal beyond locking this
// invariant, so this is source-level (mirrors SessionBottom.dedup.test.ts).
describe('SessionBottom - blocked-send gate is scoped to reply-choice sends', () => {
  const source = readFileSync(resolve(__dirname, 'SessionBottom.tsx'), 'utf8');

  it('handleEditorSubmit always gates (unconditional sendBlockedReason)', () => {
    const handleEditorSubmit = source.slice(
      source.indexOf('const handleEditorSubmit ='),
      source.indexOf('const sendPromptCallback =')
    );
    expect(handleEditorSubmit).toMatch(/sendPromptViaComposer\(\{\s*sendBlockedReason,/);
  });

  it('sendPromptCallback gates only when the caller opts in via respectBlockedState', () => {
    const sendPromptCallback = source.slice(source.indexOf('const sendPromptCallback ='));
    expect(sendPromptCallback).toContain('sendBlockedReason: options?.respectBlockedState ? sendBlockedReason : null,');
  });

  it('a refused reply-choice click toasts every reason, while Enter keeps the composer gate', () => {
    expect(source).toContain('createBlockedSendToastGate({ toastEveryReason: true })');
    const handleEditorSubmit = source.slice(
      source.indexOf('const handleEditorSubmit ='),
      source.indexOf('const sendPromptCallback =')
    );
    expect(handleEditorSubmit).toContain('shouldToastBlockedSend,');
    const sendPromptCallback = source.slice(source.indexOf('const sendPromptCallback ='));
    expect(sendPromptCallback).toContain('shouldToastBlockedSend: shouldToastBlockedClick,');
  });

  it('logs blocked sends through their own every-reason limiter, not the toast gates', () => {
    expect(source).toContain(
      'const [shouldLogBlockedSend] = useState(() => createBlockedSendToastGate({ toastEveryReason: true }));'
    );
    const handleEditorSubmit = source.slice(
      source.indexOf('const handleEditorSubmit ='),
      source.indexOf('const sendPromptCallback =')
    );
    expect(handleEditorSubmit).toContain('onBlocked: logBlockedSend,');
    const sendPromptCallback = source.slice(source.indexOf('const sendPromptCallback ='));
    expect(sendPromptCallback).toContain('onBlocked: logBlockedSend,');
  });

  it('feeds the socket first-open latch into the gate, so a first connect is not labelled reconnecting', () => {
    const websocketDestructure = source.split('\n').find(line => line.includes('= useWebsocket()'));
    expect(websocketDestructure).toContain('hasEverOpened: hasSocketEverOpened');
    const gateCall = source.slice(
      source.indexOf('getSendBlockedReason({'),
      source.indexOf('});', source.indexOf('getSendBlockedReason({'))
    );
    expect(gateCall).toMatch(/^\s*hasSocketEverOpened,$/m);
  });
});

// Behaviour of each piece: useMessageDraft.test.ts (draft kept), sendBlockedReason.test.ts and
// sendPromptViaComposer.test.ts (Enter held). This locks the wiring a full render would cover.
describe('SessionBottom - a notebook still opening', () => {
  const source = readFileSync(resolve(__dirname, 'SessionBottom.tsx'), 'utf8');
  const containerSource = readFileSync(resolve(__dirname, '../SessionContainer.tsx'), 'utf8');

  it('SessionContainer names the session it shows to the composer', () => {
    expect(containerSource).toContain('<SessionBottom ref={sessionBottomRef} openingSessionId={currentSessionId} />');
  });

  it('drafts under the opening session and holds sends until the context adopts it', () => {
    expect(source).toContain('const draftSessionId = composerDraftSessionId(currentSessionId, openingSessionId);');
    expect(source).toContain('const isSessionOpening = draftSessionId !== currentSessionId;');
    expect(source).toContain('setDraft(draftSessionId ?? NEW_NOTEBOOK_DRAFT_KEY, newValue);');
    expect(source).toContain(
      'useMessageDraft(currentSessionId, setChatInputValue, setDraft, getDraft, clearDraft, openingSessionId);'
    );
    const gateCall = source.slice(
      source.indexOf('getSendBlockedReason({'),
      source.indexOf('});', source.indexOf('getSendBlockedReason({'))
    );
    expect(gateCall).toMatch(/^\s*isSessionOpening,$/m);
  });
});
