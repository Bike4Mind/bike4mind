import { parseArgs } from 'node:util';
import { signTicket } from '../src/testing/ticketSigner.ts';
import { TICKET_ROLES, type TicketRole } from '../src/ticket.ts';
import { DEV_ENV, loadDevKey } from './devKey.ts';

/**
 * Prints a ticket for the local dev relay (`pnpm dev`), signed with the local dev key:
 * `pnpm --filter @bike4mind/relay ticket --role client --host-id <uuid> --device-id <uuid>`.
 * Tickets are single use and expire after 60 s, as the backend's will.
 */
const { values } = parseArgs({
  options: {
    role: { type: 'string', default: 'host' },
    sub: { type: 'string', default: 'local-user' },
    'host-id': { type: 'string' },
    'device-id': { type: 'string' },
    env: { type: 'string', default: DEV_ENV },
  },
});

const isRole = (value: string): value is TicketRole => (TICKET_ROLES as readonly string[]).includes(value);
if (!isRole(values.role)) {
  process.stderr.write(`--role must be one of ${TICKET_ROLES.join(', ')}\n`);
  process.exit(2);
}

const { privateKey } = loadDevKey();
process.stdout.write(
  `${signTicket(privateKey, {
    sub: values.sub,
    role: values.role,
    env: values.env,
    hostId: values['host-id'],
    deviceId: values['device-id'],
  })}\n`
);
