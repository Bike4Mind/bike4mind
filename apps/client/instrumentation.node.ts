/**
 * Node.js-only Instrumentation
 *
 * Imported by instrumentation.ts only when NEXT_RUNTIME is 'nodejs' (not edge or client).
 * Next.js does not load this file by itself.
 *
 * Next's own server already installs log-only uncaughtException/unhandledRejection
 * listeners, so the handlers registered here add structured logging without changing
 * whether the process exits. Next's listener still console.errors every such event, so
 * each one is logged twice and network-class errors still reach error severity.
 */
import { registerProcessErrorHandlers } from '@bike4mind/utils/lambdaErrorHandler';
import { installConsoleRedaction } from '@bike4mind/observability';
import { warnIfPlaintextSecretsOptOut } from '@bike4mind/server-utils/security/plaintextSecretsOptOut';
import { Logger } from '@bike4mind/observability';

export function register() {
  installConsoleRedaction();
  registerProcessErrorHandlers(undefined, 'NextServer');
  warnIfPlaintextSecretsOptOut(new Logger({ metadata: { service: 'NextServer' } }));
}
