/**
 * What Bob never does while it drives a capture page: click a control whose label says it changes
 * account state, submit a form, or follow a link to a path that does either.
 */
const ACCOUNT_CHANGING_LABEL = new RegExp(
  [
    '\\b(sign|log)\\s*-?\\s*(out|off)\\b',
    '\\b(delete|remove|deactivate|destroy|erase|unsubscribe|cancel)\\b',
    '\\bclose\\s+(my\\s+|your\\s+|the\\s+)?account\\b',
    '\\b(purchase|buy|checkout|check\\s+out|pay|order|subscribe|upgrade|donate|book)\\b',
    '\\b(send|submit|save|post|publish|confirm|transfer|invite|share|reply)\\b',
  ].join('|'),
  'i'
);

const ACCOUNT_CHANGING_PATH =
  /(^|\/)(delete|destroy|remove|deactivate|unsubscribe|cancel|checkout|purchase|buy|pay|payments?|subscribe|upgrade)([-_/.]|$)/i;

export const isAccountChangingLabel = (label: string): boolean => ACCOUNT_CHANGING_LABEL.test(label);

export const isAccountChangingPath = (pathname: string): boolean => ACCOUNT_CHANGING_PATH.test(pathname);

/** A control Bob may click: not a form submit, not a link away, and not labelled as an account change. */
export function mayClick(control: { label: string; submits: boolean; link: boolean }): boolean {
  return !control.submits && !control.link && control.label.trim() !== '' && !isAccountChangingLabel(control.label);
}
