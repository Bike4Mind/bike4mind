import { z } from 'zod';

/**
 * Credits settled in one UTC calendar month. A meter whose `period` is not the current month reads as 0;
 * the next settlement rolls it over (UserApiKeyRepository.incrementSpend, OAuthGrantRepository.incrementMonthlySpend).
 */
export type MonthlySpendMeter = {
  /** UTC calendar month, `YYYY-MM`. */
  period: string;
  credits: number;
};

/** Upper bound for a monthly cap, the same ceiling the embed lifetime cap uses. */
export const MONTHLY_SPEND_CAP_MAX_CREDITS = 100_000_000;

/** A cap value: whole positive credits, or null to clear the cap. */
export const MonthlySpendCapInputSchema = z.object({
  monthlySpendCap: z.number().int().positive().max(MONTHLY_SPEND_CAP_MAX_CREDITS).nullable(),
});
export type MonthlySpendCapInput = z.infer<typeof MonthlySpendCapInputSchema>;

export const monthlySpendPeriod = (now: Date): string => now.toISOString().slice(0, 7);

export const creditsSpentInPeriod = (meter: MonthlySpendMeter | null | undefined, period: string): number =>
  meter?.period === period ? meter.credits : 0;

/** What a pre-flight reads about one OAuth grant. */
export type OAuthGrantSpendState = {
  monthlySpendCap?: number;
  monthSpend?: MonthlySpendMeter;
};

/**
 * The spend side of the OAuth grant repository (packages/database OAuthGrantModel), declared here so
 * services can meter a grant without depending on the database package.
 */
export interface IOAuthGrantSpendRepository {
  /** The active grant's cap and meter; null when the grant is missing or revoked. */
  findSpendState(userId: string, clientId: string): Promise<OAuthGrantSpendState | null>;
  /** findSpendState by grant id: an MCP connector request carries its grant's id where a key's id would be. */
  findSpendStateById(grantId: string): Promise<OAuthGrantSpendState | null>;
  /** Adds settled credits to the active grant's meter for `period`, rolling the meter over first if needed. */
  incrementMonthlySpend(userId: string, clientId: string, credits: number, period: string): Promise<void>;
  /** incrementMonthlySpend by grant id, for an MCP connector grant. */
  incrementMonthlySpendById(grantId: string, credits: number, period: string): Promise<void>;
  /** Sets or clears ($unset on null) the active grant's cap. Returns false when no active grant matched. */
  setMonthlySpendCap(userId: string, clientId: string, monthlySpendCap: number | null): Promise<boolean>;
}
