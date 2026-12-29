import type { FeedbackDiagnosticEntry } from '@bike4mind/common';

const KIND_PREFIX: Partial<Record<FeedbackDiagnosticEntry['kind'], string>> = {
  failed_request: 'failed request',
  unhandled_rejection: 'unhandled rejection',
};

function errorLine(entry: FeedbackDiagnosticEntry): string {
  const request = [
    [entry.method, entry.route].filter(Boolean).join(' '),
    entry.status === undefined ? '' : `-> ${entry.status}`,
    entry.requestId ? `(request ${entry.requestId})` : '',
  ]
    .filter(Boolean)
    .join(' ');
  const time = new Date(entry.at).toLocaleTimeString('en-GB');
  return `${time} ${[KIND_PREFIX[entry.kind], entry.message, request].filter(Boolean).join(': ')}`;
}

function contextLines(entries: readonly FeedbackDiagnosticEntry[]): string[] {
  const facts = entries.map(({ message = '' }) => {
    const split = message.indexOf(': ');
    return split === -1 ? [message, ''] : [message.slice(0, split), message.slice(split + 2)];
  });
  const width = Math.max(0, ...facts.map(([key]) => key.length));
  return facts.map(([key, value]) => `${key.padEnd(width)}  ${value}`.trimEnd());
}

/**
 * One line per entry a report will send, showing every field it holds, in reading order: the
 * reported error, the context, then the other errors newest first. Main puts the reported error
 * last among the errors.
 */
export function diagnosticLines(entries: readonly FeedbackDiagnosticEntry[], hasReportedError: boolean): string[] {
  const errors = entries.filter(entry => entry.kind !== 'context').reverse();
  const reported = hasReportedError ? errors.slice(0, 1) : [];
  const others = errors.slice(reported.length).sort((a, b) => b.at - a.at);
  return [
    ...reported.map(errorLine),
    ...contextLines(entries.filter(entry => entry.kind === 'context')),
    ...others.map(errorLine),
  ];
}
