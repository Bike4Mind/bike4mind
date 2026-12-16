import { z } from 'zod';

const ONE_LIST_UNSUBSCRIBE_TARGET = /^<[^<>\s]+>(, ?<[^<>\s]+>)*$/;

/**
 * The only headers a queued mail may carry (RFC 2369 and RFC 8058 one-click unsubscribe). Strict, and
 * every value forbids whitespace inside a target, so a caller cannot inject CR/LF or set any other header.
 */
export const MailHeadersSchema = z
  .object({
    'List-Unsubscribe': z.string().max(2048).regex(ONE_LIST_UNSUBSCRIBE_TARGET),
    'List-Unsubscribe-Post': z.literal('List-Unsubscribe=One-Click').optional(),
  })
  .strict();

export type MailHeaders = z.infer<typeof MailHeadersSchema>;
