import { describe, expect, it } from 'vitest';
import {
  VOICE_ACTION,
  createBody,
  formFieldOf,
  maxSpendOf,
  maxSpendWorking,
  newBonusForm,
  patchBody,
  claimByOf,
  statusOf,
  validateForm,
  type BonusForm,
} from './rewardModel';

const form = (overrides: Partial<BonusForm> = {}): BonusForm => ({
  action: VOICE_ACTION,
  amount: '250',
  firstN: '',
  startsAt: '2026-12-18T09:00',
  endsAt: '2026-12-25T23:59',
  claimGraceDays: '7',
  minSeconds: '30',
  blurb: 'Finish a voice call',
  ...overrides,
});

describe('maxSpendOf', () => {
  it('pays every recipient when no first N is set', () => {
    expect(maxSpendOf(form(), 2400)).toMatchObject({ maxSpend: 600_000, people: 2400, limitedByFirstN: false });
  });

  it('follows the first N when it is below the recipients', () => {
    expect(maxSpendOf(form({ amount: '100', firstN: '500' }), 2400)).toMatchObject({
      maxSpend: 50_000,
      people: 500,
      limitedByFirstN: true,
    });
  });

  it('applies no audience limit, so a big campaign shows its full max spend', () => {
    expect(maxSpendOf(form({ amount: '10' }), 100_000).maxSpend).toBe(1_000_000);
  });

  it('never drops below what a running bonus already paid, and says so', () => {
    const live = maxSpendOf(form({ amount: '10', firstN: '1' }), 2400, 5_000);
    expect(live.maxSpend).toBe(5_000);
    expect(maxSpendWorking(live)).toBe('= already paid out');
    expect(maxSpendWorking(maxSpendOf(form({ amount: '100', firstN: '500' }), 2400))).toBe('= first 500 people x 100');
  });
});

describe('validateForm', () => {
  it('asks for a whole amount and a sane window', () => {
    expect(validateForm(form({ amount: '', endsAt: '2026-12-17T09:00' }), 'draft')).toEqual({
      amount: 'Enter a whole number of credits.',
      endsAt: 'Ends must be after Starts.',
    });
  });

  it('refuses a running bonus first N below its claims', () => {
    expect(validateForm(form({ firstN: '10' }), 'active', 214).firstN).toBe(
      "Can't be lower than the 214 people who already claimed it."
    );
  });

  it('takes 0 to 60 claim grace days', () => {
    expect(validateForm(form({ claimGraceDays: '0' }), 'draft')).toEqual({});
    expect(validateForm(form({ claimGraceDays: '61' }), 'draft').claimGraceDays).toBe('Enter 0 to 60 days.');
    expect(validateForm(form({ claimGraceDays: '' }), 'draft').claimGraceDays).toBe('Enter 0 to 60 days.');
  });

  it('accepts an empty first N and minimum length', () => {
    expect(validateForm(form({ firstN: '', minSeconds: '' }), 'draft')).toEqual({});
  });
});

describe('patchBody', () => {
  it('sends only the changed fields a running bonus still lets change', () => {
    const saved = form();
    const edited = form({ amount: '999', firstN: '700', endsAt: '2026-12-31T23:59', blurb: 'New text' });
    expect(patchBody(saved, edited, 'active')).toEqual({
      firstN: 700,
      endsAt: new Date('2026-12-31T23:59').toISOString(),
      blurb: 'New text',
    });
  });

  it('sends the trigger with its params when the minimum call length changes on a draft', () => {
    expect(patchBody(form(), form({ minSeconds: '45' }), 'draft')).toEqual({
      trigger: { kind: 'action', action: VOICE_ACTION, params: { minConnectedSeconds: 45 } },
    });
  });

  it('sends a changed claim grace on a running bonus', () => {
    expect(patchBody(form(), form({ claimGraceDays: '14' }), 'active')).toEqual({ claimGraceDays: 14 });
  });

  it('clears the first N with null', () => {
    expect(patchBody(form({ firstN: '500' }), form({ firstN: '' }), 'paused')).toEqual({ firstN: null });
  });
});

describe('createBody', () => {
  it('leaves Starts out when empty so the server opens it with the send', () => {
    const body = createBody(form({ startsAt: '', blurb: '  ' }), 'job1');
    expect(body).not.toHaveProperty('startsAt');
    expect(body).toMatchObject({
      campaignRef: { channel: 'email', id: 'job1' },
      reward: { kind: 'credits', amount: 250 },
      firstN: null,
      claimGraceDays: 7,
      blurb: null,
    });
  });
});

describe('claimByOf', () => {
  it('is Ends plus the grace days', () => {
    expect(claimByOf({ endsAt: '2026-12-25T23:59', claimGraceDays: '7' })?.getTime()).toBe(
      new Date('2026-12-25T23:59').getTime() + 7 * 24 * 60 * 60 * 1000
    );
    expect(claimByOf({ endsAt: '', claimGraceDays: '7' })).toBeNull();
  });
});

describe('newBonusForm', () => {
  it('ends a week out at the end of the day, with no amount picked', () => {
    const draft = newBonusForm(VOICE_ACTION, new Date(2026, 11, 18, 10, 0));
    expect(draft).toMatchObject({
      action: VOICE_ACTION,
      amount: '',
      endsAt: '2026-12-25T23:59',
      startsAt: '',
      claimGraceDays: '7',
    });
  });
});

describe('formFieldOf / statusOf', () => {
  it('maps server fields onto inputs', () => {
    expect(formFieldOf('reward.amount')).toBe('amount');
    expect(formFieldOf('trigger.params')).toBe('minSeconds');
    expect(formFieldOf('confirmMaxSpend')).toBeNull();
  });

  const stats = (fullyClaimed: boolean) => ({
    recipients: 10,
    clicks: 0,
    claims: 10,
    queued: 0,
    paidCredits: 100,
    maxSpend: 100,
    fullyClaimed,
  });

  const now = new Date('2026-12-20T12:00:00.000Z');
  const future = '2026-12-25T12:00:00.000Z';
  const past = '2026-12-20T11:59:00.000Z';

  it('labels a running bonus that has paid out its pool as fully claimed', () => {
    expect(statusOf({ status: 'active', endsAt: future, stats: stats(true) }, now)).toEqual({
      tone: 'neutral',
      label: 'Fully claimed',
    });
    expect(statusOf({ status: 'paused', endsAt: future, stats: stats(false) }, now).label).toBe('Paused');
  });

  it('labels a running bonus past its Ends as ended, as claims and the Gears page treat it', () => {
    expect(statusOf({ status: 'active', endsAt: past, stats: stats(false) }, now)).toEqual({
      tone: 'neutral',
      label: 'Ended',
    });
    expect(statusOf({ status: 'paused', endsAt: past, stats: stats(true) }, now).label).toBe('Ended');
    expect(statusOf({ status: 'active', endsAt: future, stats: stats(false) }, now).label).toBe('Active');
  });

  it('labels an active bonus between Ends and claim-by as claims open, and ended after', () => {
    const claimBy = '2026-12-27T11:59:00.000Z';
    expect(statusOf({ status: 'active', endsAt: past, claimBy, stats: stats(false) }, now)).toEqual({
      tone: 'warn',
      label: 'Claims open',
    });
    expect(statusOf({ status: 'paused', endsAt: past, claimBy, stats: stats(false) }, now).label).toBe('Ended');
    expect(statusOf({ status: 'active', endsAt: past, claimBy: past, stats: stats(false) }, now).label).toBe('Ended');
  });
});
