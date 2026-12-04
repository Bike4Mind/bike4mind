import { escapeHtml } from './renderSpendNotificationEmail';
import type { DataLakeGrantOfferRole } from '@bike4mind/common';

/** `offered` goes to the recipient, who must act; `accepted`/`declined` go back to the offerer. */
export type GrantOfferEmailKind = 'offered' | 'accepted' | 'declined';

export interface GrantOfferEmailInput {
  kind: GrantOfferEmailKind;
  lakeName: string;
  role: DataLakeGrantOfferRole;
  /** The other party's display name; the copy falls back to a role word when absent. */
  counterpartName?: string;
  /** The offer's own expiry, named in the `offered` copy. */
  expiresAt?: Date;
}

const FOOTER =
  '<p style="color:#666;font-size:12px">You are receiving this because you are party to a data lake access offer.</p>';

const wrap = (lake: string, body: string) => `<div><p><strong>${lake}</strong></p>${body}${FOOTER}</div>`;

const ROLE_COPY: Record<DataLakeGrantOfferRole, string> = {
  reader: 'reader access',
  curator: 'curator access (which also lets its instructions enter your chats when you use it)',
};

/** Pure: no I/O. Carries only the lake name, the role and a display name. */
export function renderGrantOfferEmail(input: GrantOfferEmailInput): { subject: string; html: string } {
  const lake = escapeHtml(input.lakeName);
  const subjectName = input.lakeName.replace(/[\r\n]+/g, ' ');
  const who = input.counterpartName ? escapeHtml(input.counterpartName) : undefined;
  const expiresAt = input.expiresAt ? input.expiresAt.toISOString().slice(0, 10) : undefined;

  switch (input.kind) {
    case 'offered':
      return {
        subject: `You have been offered access to "${subjectName}"`,
        html: wrap(
          lake,
          `<p>${who ?? 'Someone'} has offered you ${ROLE_COPY[input.role]} to this data lake.</p>` +
            `<p>Nothing changes until you accept. Open the Data Lakes manager to accept or decline` +
            `${expiresAt ? `; the offer expires on ${expiresAt}` : ''}.</p>`
        ),
      };
    case 'accepted':
      return {
        subject: `Access to "${subjectName}" was accepted`,
        html: wrap(lake, `<p>${who ?? 'The person you invited'} accepted ${input.role} access to this data lake.</p>`),
      };
    case 'declined':
      return {
        subject: `Access offer for "${subjectName}" was declined`,
        html: wrap(
          lake,
          `<p>${who ?? 'The person you invited'} declined ${input.role} access to this data lake. Nothing was granted.</p>`
        ),
      };
    default:
      throw new Error(`renderGrantOfferEmail: unhandled kind "${String(input.kind)}"`);
  }
}
