import { z } from 'zod';

/** A campaign variable name, used as {{key}} in a template. */
export const EMAIL_VARIABLE_KEY_PATTERN = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;

export const EMAIL_VARIABLE_MAX_VALUE_LENGTH = 10000;
export const EMAIL_COMPUTED_VARIABLE_MAX_OFFSET_HOURS = 8760;

/** Filled in per recipient by the campaign render (server-utils email/renderCampaign.ts); keep in sync. */
export const RESERVED_EMAIL_VARIABLE_KEYS: readonly string[] = [
  'recipientEmail',
  'userEmail',
  'userName',
  'userFirstName',
  'appName',
  'date',
  'unsubscribeUrl',
  'preferencesUrl',
  'webVersionUrl',
  'bonusEndsAt',
  'bonusClaimBy',
];

const emailVariableKeySchema = z
  .string()
  .regex(EMAIL_VARIABLE_KEY_PATTERN, 'Use a letter, then letters, digits or underscores (at most 64)')
  .refine(key => !RESERVED_EMAIL_VARIABLE_KEYS.includes(key), 'This name is filled in for each recipient');

export const emailJobVariablesSchema = z.record(
  emailVariableKeySchema,
  z.string().max(EMAIL_VARIABLE_MAX_VALUE_LENGTH)
);

/** offerEndsAt: the send start plus offsetHours, rendered as 'YYYY-MM-DD HH:mm UTC'. */
export const emailComputedVariableSchema = z.object({
  key: emailVariableKeySchema,
  kind: z.literal('offerEndsAt'),
  offsetHours: z.number().int().min(1).max(EMAIL_COMPUTED_VARIABLE_MAX_OFFSET_HOURS),
});

export const emailComputedVariablesSchema = z
  .array(emailComputedVariableSchema)
  .max(10)
  .refine(rules => new Set(rules.map(r => r.key)).size === rules.length, 'Computed variable keys must be unique');

export type EmailComputedVariable = z.infer<typeof emailComputedVariableSchema>;

/** Rejects a key set both as a plain variable and as a computed one, since only one could render. */
export function findEmailVariableKeyConflicts(
  variables: Record<string, string> | undefined,
  computedVariables: EmailComputedVariable[] | undefined
): string[] {
  if (!variables || !computedVariables) return [];
  return computedVariables.map(rule => rule.key).filter(key => Object.prototype.hasOwnProperty.call(variables, key));
}
