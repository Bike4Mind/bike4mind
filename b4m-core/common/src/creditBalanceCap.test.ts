import { describe, expect, it } from 'vitest';
import {
  assertWithinCreditBalanceCap,
  cappedCreditAddition,
  CreditBalanceCapExceededError,
  creditBalanceCapFor,
  creditBalanceCapNetOfHeld,
  isCreditBalanceCapExceededError,
  ORG_CREDIT_BALANCE_CAP,
  USER_CREDIT_BALANCE_CAP,
} from './creditBalanceCap';
import { HttpStatus } from './errors';
import { CreditHolderType } from './types/entities/CreditHolderTypes';

describe('credit balance caps', () => {
  it('caps users and organizations and leaves agents uncapped', () => {
    expect(USER_CREDIT_BALANCE_CAP).toBe(1_666_667);
    expect(ORG_CREDIT_BALANCE_CAP).toBe(16_670_000);
    expect(creditBalanceCapFor(CreditHolderType.User)).toBe(USER_CREDIT_BALANCE_CAP);
    expect(creditBalanceCapFor(CreditHolderType.Organization)).toBe(ORG_CREDIT_BALANCE_CAP);
    expect(creditBalanceCapFor(CreditHolderType.Agent)).toBeNull();
  });
});

describe('cappedCreditAddition', () => {
  const cap = 1_000;

  it('adds in full under the cap', () => {
    expect(cappedCreditAddition(100, 200, cap)).toBe(200);
  });

  it('adds in full when the sum lands exactly on the cap', () => {
    expect(cappedCreditAddition(800, 200, cap)).toBe(200);
  });

  it('adds only the room left when the addition crosses the cap', () => {
    expect(cappedCreditAddition(900, 200, cap)).toBe(100);
  });

  it('adds nothing at the cap', () => {
    expect(cappedCreditAddition(cap, 200, cap)).toBe(0);
  });

  it('adds nothing to a balance already over the cap', () => {
    expect(cappedCreditAddition(cap + 500, 200, cap)).toBe(0);
  });

  it('treats a negative balance as more room, never less', () => {
    expect(cappedCreditAddition(-100, 1_050, cap)).toBe(1_050);
    expect(cappedCreditAddition(-100, 2_000, cap)).toBe(1_100);
  });
});

describe('CreditBalanceCapExceededError', () => {
  it('states the balance, the cap and the room left for a user', () => {
    const error = new CreditBalanceCapExceededError({
      ownerType: CreditHolderType.User,
      ownerId: 'user-1',
      balance: 1_600_000,
      cap: USER_CREDIT_BALANCE_CAP,
      requestedCredits: 100_000,
    });
    expect(error.message).toBe(
      "This user's balance is 1,600,000. The maximum is 1,666,667, so you can grant up to 66,667."
    );
    expect(error.statusCode).toBe(HttpStatus.UnprocessableEntity);
    expect(error.additionalInfo).toEqual({ balance: 1_600_000, cap: USER_CREDIT_BALANCE_CAP, maxGrant: 66_667 });
  });

  it("counts what the user's agents hold toward the balance and the room left", () => {
    const error = new CreditBalanceCapExceededError({
      ownerType: CreditHolderType.User,
      ownerId: 'user-1',
      balance: 600_000,
      heldCredits: 1_000_000,
      cap: USER_CREDIT_BALANCE_CAP,
      requestedCredits: 100_000,
    });
    expect(error.message).toBe(
      "This user's balance is 600,000, plus 1,000,000 held by their agents. The maximum is 1,666,667, so you can grant up to 66,667."
    );
    expect(error.additionalInfo).toEqual({
      balance: 600_000,
      cap: USER_CREDIT_BALANCE_CAP,
      maxGrant: 66_667,
      heldCredits: 1_000_000,
    });
  });

  it('names an organization and reports no room for a balance over the cap', () => {
    const error = new CreditBalanceCapExceededError({
      ownerType: CreditHolderType.Organization,
      ownerId: 'org-1',
      balance: 20_000_000,
      cap: ORG_CREDIT_BALANCE_CAP,
      requestedCredits: 1,
    });
    expect(error.message).toBe(
      "This organization's balance is 20,000,000. The maximum is 16,670,000, so you can grant up to 0."
    );
  });

  it('is recognised by name across module copies', () => {
    const lookalike = Object.assign(new Error('x'), { name: 'CreditBalanceCapExceededError' });
    expect(isCreditBalanceCapExceededError(lookalike)).toBe(true);
    expect(isCreditBalanceCapExceededError(new Error('x'))).toBe(false);
  });
});

describe('creditBalanceCapNetOfHeld', () => {
  it('lowers the cap by what agents hold and never below zero', () => {
    expect(creditBalanceCapNetOfHeld(1_000, 0)).toBe(1_000);
    expect(creditBalanceCapNetOfHeld(1_000, 400)).toBe(600);
    expect(creditBalanceCapNetOfHeld(1_000, 5_000)).toBe(0);
  });
});

describe('assertWithinCreditBalanceCap', () => {
  const user = { ownerType: CreditHolderType.User, ownerId: 'user-1' };

  it('passes a grant that fits, including one landing exactly on the cap', () => {
    expect(() => assertWithinCreditBalanceCap({ ...user, balance: 0, credits: USER_CREDIT_BALANCE_CAP })).not.toThrow();
  });

  it('refuses a grant that crosses the cap', () => {
    expect(() => assertWithinCreditBalanceCap({ ...user, balance: 1_600_000, credits: 66_668 })).toThrow(
      CreditBalanceCapExceededError
    );
  });

  it('counts agent-held credits: the same grant fits with no agents and is refused with them', () => {
    const fits = { ...user, balance: 600_000, credits: 1_000_000 };
    expect(() => assertWithinCreditBalanceCap(fits)).not.toThrow();
    expect(() => assertWithinCreditBalanceCap({ ...fits, heldCredits: 1_000_000 })).toThrow(
      "This user's balance is 600,000, plus 1,000,000 held by their agents. The maximum is 1,666,667, so you can grant up to 66,667."
    );
  });

  it('never checks agents', () => {
    expect(() =>
      assertWithinCreditBalanceCap({ ownerType: CreditHolderType.Agent, ownerId: 'a', balance: 1e12, credits: 1e12 })
    ).not.toThrow();
  });
});
