import { MONTHLY_SPEND_CAP_MAX_CREDITS } from '@bike4mind/common';

/** A cap field's value: a whole number of credits, null for an empty field, or 'invalid'. */
export const parseMonthlySpendCap = (raw: string): number | null | 'invalid' => {
  const trimmed = raw.trim();
  if (trimmed === '') return null;
  if (!/^\d+$/.test(trimmed)) return 'invalid';
  const value = Number(trimmed);
  return value > 0 && value <= MONTHLY_SPEND_CAP_MAX_CREDITS ? value : 'invalid';
};
