import { useEffect, useState } from 'react';
import Box from '@mui/joy/Box';
import type { ApprovalLogExportOptions, ApprovalLogExportPreview } from '@shared/approvalLogExport';
import type { Story, StoryDefault } from '../stories/ladleTypes';
import { ExportApprovalLogDialog } from './ExportApprovalLogDialog';
import { ToolCallList } from './ToolCallList';

export default { title: 'Approvals / Export approval log' } satisfies StoryDefault;

const PLAIN = [
  '{"ts":"2026-12-10T14:02:11Z","mode":"auto","tool":"bash_execute","reasonCodes":["outbound"],"asked":true,"outcome":"allowed","patterns":["git push *"]}',
  '{"ts":"2026-12-10T14:09:40Z","mode":"auto","tool":"bash_execute","reasonCodes":["unknown"],"asked":true,"outcome":"denied","patterns":["rm *"]}',
].join('\n');
const DETAILED = [
  '{"ts":"2026-12-10T14:02:11Z","mode":"auto","tool":"bash_execute","reasonCodes":["outbound"],"asked":true,"outcome":"allowed","patterns":["git push *"],"sessionTitle":"Release prep","input":"git push origin main"}',
  '{"ts":"2026-12-10T14:09:40Z","mode":"auto","tool":"bash_execute","reasonCodes":["unknown"],"asked":true,"outcome":"denied","patterns":["rm *"],"sessionTitle":"Release prep","input":"rm -rf build"}',
].join('\n');

type Bridge = {
  preview(options: ApprovalLogExportOptions): Promise<ApprovalLogExportPreview>;
  save(): Promise<{ ok: true; saved: boolean } | { ok: false; error: 'save-failed' }>;
};

const working: Bridge = {
  preview: async options =>
    options.includeDetails
      ? { ok: true, text: `${DETAILED}\n`, callCount: 2, chatsNamed: 2 }
      : { ok: true, text: `${PLAIN}\n`, callCount: 2, chatsNamed: 0 },
  save: async () => ({ ok: true, saved: true }),
};

function Harness({
  bridge,
  sessionId = null,
  tickOptIn = false,
  clickSave = false,
}: {
  bridge: Bridge;
  sessionId?: string | null;
  /** Turns the opt-in on once the dialog is up, to show that state. */
  tickOptIn?: boolean;
  /** Presses Save once the preview is in, to show what a failed save looks like. */
  clickSave?: boolean;
}) {
  const [ready, setReady] = useState(false);
  useEffect(() => {
    const host = window as unknown as { b4m?: Record<string, unknown> };
    host.b4m = {
      ...host.b4m,
      permissions: { previewApprovalLogExport: bridge.preview, saveApprovalLogExport: bridge.save },
    };
    setReady(true);
  }, [bridge]);
  useEffect(() => {
    if (!ready || !tickOptIn) return;
    const timer = setTimeout(() => {
      document.querySelector<HTMLInputElement>('[data-testid="export-approval-log-include-details"]')?.click();
    }, 300);
    return () => clearTimeout(timer);
  }, [ready, tickOptIn]);
  useEffect(() => {
    if (!ready || !clickSave) return;
    const timer = setTimeout(() => {
      document.querySelector<HTMLButtonElement>('[data-testid="export-approval-log-save-btn"]')?.click();
    }, 500);
    return () => clearTimeout(timer);
  }, [ready, clickSave]);
  return ready ? <ExportApprovalLogDialog open sessionId={sessionId} onClose={() => {}} onSaved={() => {}} /> : null;
}

export const Default: Story = () => <Harness bridge={working} />;
export const FromApprovalCard: Story = () => <Harness bridge={working} sessionId="chat-a" />;
export const OptInOn: Story = () => <Harness bridge={working} tickOptIn />;
export const Loading: Story = () => <Harness bridge={{ ...working, preview: () => new Promise(() => {}) }} />;
export const Empty: Story = () => (
  <Harness bridge={{ ...working, preview: async () => ({ ok: true, text: '', callCount: 0, chatsNamed: 0 }) }} />
);
export const ReadError: Story = () => (
  <Harness bridge={{ ...working, preview: async () => ({ ok: false, error: 'unreadable' }) }} />
);
export const SaveError: Story = () => (
  <Harness bridge={{ ...working, save: async () => ({ ok: false, error: 'save-failed' }) }} clickSave />
);

/** The approval card with its feedback link, which opens the dialog above for the current chat. */
export const ApprovalCardLink: Story = () => (
  <Box sx={{ maxWidth: 560, p: 2 }}>
    <ToolCallList
      sessionId="chat-a"
      onRespond={() => {}}
      calls={[
        {
          id: 'call-1',
          name: 'bash_execute',
          input: { command: 'git push origin main' },
          status: 'awaiting-approval',
          approvalId: 'approval-1',
          approvalDetail: 'git push origin main',
        },
      ]}
    />
  </Box>
);
