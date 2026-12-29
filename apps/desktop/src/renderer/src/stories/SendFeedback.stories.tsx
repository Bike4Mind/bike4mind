import { useEffect } from 'react';
import Box from '@mui/joy/Box';
import { FeedbackType, type FeedbackDiagnosticEntry } from '@bike4mind/common';
import type { AuthState } from '@shared/auth';
import type { FeedbackSubmitResult, ReportedError } from '@shared/feedback';
import type { HostNotificationDelivery } from '@shared/hostBridge';
import { initialUpdateState } from '@shared/update';
import { chatBackedHostBridge } from '../__fixtures__/chatBackedHostBridge';
import { SendFeedbackDialog } from '../auth/SendFeedbackDialog';
import { SignInCard } from '../auth/SignInCard';
import { SpawnFailureToast } from '../chat/SpawnFailureToast';
import { UpdateNotice } from '../chat/UpdateNotice';
import { FeedbackHost } from '../feedback/FeedbackHost';
import type { FeedbackRequest } from '../feedback/feedbackStore';
import type { Story, StoryDefault } from './ladleTypes';

export default { title: 'Send feedback' } satisfies StoryDefault;

const at = (time: string) => new Date(`2026-01-02T${time}`).getTime();
const fact = (message: string): FeedbackDiagnosticEntry => ({ kind: 'context', at: at('14:03:00'), message });

const CONTEXT: FeedbackDiagnosticEntry[] = [
  fact('app_version: 1.8.0'),
  fact('channel: stable'),
  fact('os: macOS 15.2 arm64'),
  fact('model: claude-opus-5-5'),
  fact('engine: anthropic'),
];
const ERRORS: FeedbackDiagnosticEntry[] = [
  { kind: 'unhandled_rejection', at: at('13:55:40'), message: 'Error: The window is gone' },
  {
    kind: 'failed_request',
    at: at('13:58:03'),
    method: 'GET',
    route: '/api/sessions/:redacted',
    status: 502,
    requestId: 'req-7f3a',
  },
  { kind: 'app_error', at: at('14:02:11'), message: 'spawn error: could not start in ~/projects/app' },
];
const SPAWN_ERROR: ReportedError = { kind: 'app_error', message: 'could not start in ~/projects/app', source: 'spawn' };

function stubBridge({
  entries = [...ERRORS, ...CONTEXT],
  result = async () => ({ ok: true }),
  extra = {},
}: {
  entries?: FeedbackDiagnosticEntry[];
  result?: () => Promise<FeedbackSubmitResult>;
  extra?: Record<string, unknown>;
} = {}) {
  const host = window as unknown as { b4m?: Record<string, unknown> };
  host.b4m = {
    ...host.b4m,
    account: { sendFeedback: result },
    diagnostics: { collect: async () => entries, reportShown: () => undefined },
    ...extra,
  };
}

/** Clicks through to the state a story shows, by test id, once the dialog is up. */
function Dialog({
  request = { type: FeedbackType.BUG },
  clicks = [],
}: {
  request?: FeedbackRequest;
  clicks?: readonly string[];
}) {
  useEffect(() => {
    const timers = clicks.map((testId, index) =>
      setTimeout(() => document.querySelector<HTMLElement>(`[data-testid="${testId}"]`)?.click(), 50 * (index + 1))
    );
    return () => timers.forEach(clearTimeout);
  }, [clicks]);
  return <SendFeedbackDialog request={request} onClose={() => undefined} />;
}

const REASON = ['send-feedback-reason-error_shown'];
const TOGGLE = ['send-feedback-diagnostics-toggle'];
const SEND = [...REASON, 'send-feedback-submit-btn'];
const GENERAL = ['send-feedback-type-Feedback'];
const OFF = ['send-feedback-diagnostics-checkbox'];
const PREFILLED: FeedbackRequest = { type: FeedbackType.BUG, error: SPAWN_ERROR };

export const Default: Story = () => {
  stubBridge();
  return <Dialog />;
};

export const BugWithReason: Story = () => {
  stubBridge();
  return <Dialog clicks={REASON} />;
};

export const General: Story = () => {
  stubBridge();
  return <Dialog clicks={GENERAL} />;
};

export const DiagnosticsOff: Story = () => {
  stubBridge();
  return <Dialog clicks={OFF} />;
};

export const DisclosureOpen: Story = () => {
  stubBridge();
  return <Dialog clicks={TOGGLE} />;
};

export const PrefilledFromError: Story = () => {
  stubBridge();
  return <Dialog request={PREFILLED} clicks={TOGGLE} />;
};

export const NoErrorsYet: Story = () => {
  stubBridge({ entries: CONTEXT });
  return <Dialog clicks={TOGGLE} />;
};

export const Sending: Story = () => {
  stubBridge({ result: () => new Promise(() => undefined) });
  return <Dialog clicks={SEND} />;
};

export const Success: Story = () => {
  stubBridge();
  return <Dialog clicks={SEND} />;
};

export const Warning: Story = () => {
  stubBridge({
    result: async () => ({
      ok: true,
      warning: 'Saved your feedback, but we could not notify the team - please contact support if it is urgent.',
    }),
  });
  return <Dialog clicks={SEND} />;
};

export const SendError: Story = () => {
  stubBridge({ result: async () => ({ ok: false, error: 'Could not submit your feedback. Please try again.' }) });
  return <Dialog clicks={SEND} />;
};

export const SpawnToast: Story = () => {
  const listeners = new Set<(delivery: HostNotificationDelivery) => void>();
  stubBridge({
    extra: {
      host: {
        ...chatBackedHostBridge(),
        onNotification: (listener: (delivery: HostNotificationDelivery) => void) => {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
      },
    },
  });
  return <SpawnToastDemo listeners={listeners} />;
};

function SpawnToastDemo({ listeners }: { listeners: ReadonlySet<(delivery: HostNotificationDelivery) => void> }) {
  useEffect(() => {
    const params = { sessionId: 's1', title: 'My chat', message: 'Could not launch the engine process.' };
    const timer = setTimeout(() => {
      for (const listener of listeners) {
        listener({ hostId: 'local', notification: { jsonrpc: '2.0', method: 'session/spawnFailed', params } });
      }
    }, 50);
    return () => clearTimeout(timer);
  }, [listeners]);
  return (
    <>
      <SpawnFailureToast />
      <FeedbackHost />
    </>
  );
}

const SIGN_IN_FAILED: AuthState = {
  status: 'signed-out',
  environment: { preset: 'hosted', url: 'https://app.example.com', label: 'Production' },
  hostedAvailable: true,
  storage: 'available',
  busy: 'idle',
  error: { message: 'Could not reach the server. Check your connection and try again.', remedy: 'retry-sign-in' },
};

export const SignInError: Story = () => {
  stubBridge();
  return (
    <Box sx={{ p: 3, maxWidth: '27.5rem' }}>
      <SignInCard state={SIGN_IN_FAILED} />
      <FeedbackHost />
    </Box>
  );
};

export const UpdateDownloadFailed: Story = () => {
  stubBridge();
  return (
    <>
      <UpdateNotice
        state={{ ...initialUpdateState('1.8.0', true), status: 'available', version: '1.9.0' }}
        onOpenRelease={() => undefined}
        onDismiss={() => undefined}
        actions={{
          blockedBy: null,
          downloadFailed: true,
          download: () => undefined,
          install: async () => false,
          dismissBlock: () => undefined,
        }}
      />
      <FeedbackHost />
    </>
  );
};
