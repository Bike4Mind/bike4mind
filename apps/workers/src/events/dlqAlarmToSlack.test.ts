import { describe, it, expect, beforeEach, vi } from 'vitest';
import type { SNSEvent } from 'aws-lambda';
import type { SpendSignalChange } from './newAccountSpendEvent';

const resource = vi.hoisted(() => ({
  SLACK_ERROR_REPORTING_WEBHOOK_URL: { value: 'https://hooks.slack.example/webhook' },
  SLACK_ALARMS_WEBHOOK_URL: undefined as { value: string } | undefined,
  SLACK_COST_ALARMS_WEBHOOK_URL: undefined as { value: string } | undefined,
  App: { stage: 'production' },
}));

vi.mock('sst', () => ({ Resource: resource }));

// The event rules are covered end to end in newAccountSpendAlert.test.ts; here every signal posts.
vi.mock('./newAccountSpendEvent', () => ({
  claimSpendAlert: vi.fn(async () => ({ post: true, notes: [], grown: [] })),
  claimSpendResolved: vi.fn(async ({ at }: SpendSignalChange) => at),
  deliverSpendPost: vi.fn(async (_key: string, post: () => Promise<void>) => post()),
}));
const detail = vi.hoisted(() => ({
  lookupAlarmSpenders: vi.fn(async (_alarm: unknown) => ({ status: 'failed', note: '' })),
  spenderLookupSection: vi.fn(() => '*Top accounts in the window*\n1. `u1` 1.52 USD in 36 calls'),
  alarmSpendBreakdown: vi.fn(() => ({ spenders: [], unseen: 0 })),
}));
vi.mock('./youngAccountSpendDetail', () => detail);
const triage = vi.hoisted(() => ({ collect: vi.fn(), finish: vi.fn(), notify: vi.fn() }));
vi.mock('./dlqTriage', () => ({
  collectDlqTriage: triage.collect,
  finishDlqTriageDelivery: triage.finish,
  canNotifyDlqTriage: triage.notify,
}));

const providerDetail = vi.hoisted(() => ({
  providerSpendSection: vi.fn(
    async () => '*Where the spend went*\nAccounts under 7 days old: *0.00 of 21.34 USD (0%)*'
  ),
}));
vi.mock('./providerSpendDetail', () => providerDetail);

const refusedDetail = vi.hoisted(() => ({
  settle: vi.fn(async () => {}),
  refusedRequestBurstNotice: vi.fn(),
}));
vi.mock('./refusedRequestBurstDetail', () => refusedDetail);
const quiet = vi.hoisted(() => ({ markAlarmQuiet: vi.fn(), clearAlarmQuiet: vi.fn(), wasAlarmQuiet: vi.fn() }));
vi.mock('./refusedRequestPostLimit', () => quiet);
const recheck = vi.hoisted(() => ({ activeRefusedRequestAlarm: vi.fn() }));
vi.mock('./refusedRequestRecheck', async importOriginal => ({
  ...(await importOriginal<typeof import('./refusedRequestRecheck')>()),
  ...recheck,
}));

const keysDetail = vi.hoisted(() => ({
  newAccountKeysSection: vi.fn(async () => '*Accounts that made the keys*\n1. `mira4821` 3 keys'),
}));
vi.mock('./newAccountKeysDetail', () => keysDetail);

import { handler } from './dlqAlarmToSlack';

const makeEvent = (message: string): SNSEvent => ({
  Records: [
    {
      EventSource: 'aws:sns',
      EventVersion: '1.0',
      EventSubscriptionArn: 'arn:aws:sns:us-east-1:123456789012:test:abc',
      Sns: {
        Type: 'Notification',
        MessageId: 'msg-id',
        TopicArn: 'arn:aws:sns:us-east-1:123456789012:test',
        Subject: null as unknown as string,
        Message: message,
        Timestamp: '2026-01-01T00:00:00.000Z',
        SignatureVersion: '1',
        Signature: 'sig',
        SigningCertUrl: 'https://sns.example.com/cert.pem',
        UnsubscribeUrl: 'https://sns.example.com/unsubscribe',
        MessageAttributes: {},
      },
    },
  ],
});

const alarmPayload = (
  state: string,
  alarmName = 'bike4mind-production-test-alarm',
  oldState = state === 'OK' ? 'ALARM' : 'OK'
) =>
  JSON.stringify({
    AlarmName: alarmName,
    AlarmDescription: 'Test alarm description',
    NewStateValue: state,
    OldStateValue: oldState,
    NewStateReason: 'Threshold crossed',
    StateChangeTime: '2026-01-01T00:00:00.000Z',
  });

const YOUNG_ACCOUNT_ALARM = 'bike4mind-production-young-account-spend-rate';
const REFUSED_ALARM = 'bike4mind-production-refused-request-burst';
const SPEND_ALARM = 'bike4mind-production-provider-reported-spend-hourly-anthropic';

describe('dlqAlarmToSlack handler', () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    triage.collect.mockReset().mockResolvedValue(null);
    triage.finish.mockReset();
    triage.notify.mockReset().mockResolvedValue(true);
    resource.SLACK_ALARMS_WEBHOOK_URL = undefined;
    resource.SLACK_COST_ALARMS_WEBHOOK_URL = undefined;
    resource.App.stage = 'production';
    detail.lookupAlarmSpenders.mockClear();
    providerDetail.providerSpendSection.mockClear();
    refusedDetail.settle.mockClear();
    refusedDetail.refusedRequestBurstNotice.mockReset().mockResolvedValue({
      post: true,
      section: '*Top refused signed-out callers*\n- `203.0.113.9`: 180 refused',
      settle: refusedDetail.settle,
    });
    quiet.markAlarmQuiet.mockReset();
    quiet.clearAlarmQuiet.mockReset();
    quiet.wasAlarmQuiet.mockReset().mockResolvedValue(false);
    recheck.activeRefusedRequestAlarm.mockReset();
    keysDetail.newAccountKeysSection.mockClear();
    fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200, statusText: 'OK' });
    vi.stubGlobal('fetch', fetchMock);
  });

  it('lists the top accounts on a young-account spend alarm', async () => {
    await handler(makeEvent(alarmPayload('ALARM', YOUNG_ACCOUNT_ALARM)));
    expect(detail.lookupAlarmSpenders).toHaveBeenCalledOnce();
    expect(detail.lookupAlarmSpenders.mock.calls[0][0]).toMatchObject({ AlarmName: YOUNG_ACCOUNT_ALARM });
    const body = JSON.parse(fetchMock.mock.calls[0][1].body as string);
    const sections = (body.attachments[0].blocks as { type: string; text?: { text: string } }[])
      .filter(b => b.type === 'section' && b.text)
      .map(b => b.text!.text.split('\n')[0]);
    expect(sections).toEqual([
      '*What happened*',
      '*Whose it is*',
      '*Why it matters*',
      '*Top accounts in the window*',
      '*What to do*',
    ]);
    expect(JSON.stringify(body.attachments)).toContain('`u1` 1.52 USD in 36 calls');
    expect(providerDetail.providerSpendSection).not.toHaveBeenCalled();
  });

  it('breaks down the spend on a ledger provider spend alarm', async () => {
    await handler(makeEvent(alarmPayload('ALARM', 'bike4mind-production-llm-spend-hourly-openai')));
    expect(providerDetail.providerSpendSection).toHaveBeenCalledOnce();
    expect(detail.lookupAlarmSpenders).not.toHaveBeenCalled();
    const body = JSON.parse(fetchMock.mock.calls[0][1].body as string);
    expect(JSON.stringify(body.attachments)).toContain('*Where the spend went*');
  });

  it('names the top callers on a refused-request burst alarm', async () => {
    await handler(makeEvent(alarmPayload('ALARM', 'bike4mind-production-refused-request-burst')));
    expect(refusedDetail.refusedRequestBurstNotice).toHaveBeenCalledOnce();
    expect(detail.lookupAlarmSpenders).not.toHaveBeenCalled();
    expect(providerDetail.providerSpendSection).not.toHaveBeenCalled();
    const body = JSON.parse(fetchMock.mock.calls[0][1].body as string);
    expect(JSON.stringify(body.attachments)).toContain('*Top refused signed-out callers*');
    expect(refusedDetail.settle).toHaveBeenCalledExactlyOnceWith(true);
    expect(quiet.clearAlarmQuiet).toHaveBeenCalledWith(REFUSED_ALARM);
  });

  it('posts no refused-request recovery, and reads the quiet flag so it closes either way', async () => {
    refusedDetail.refusedRequestBurstNotice.mockResolvedValue({ post: false, alreadyAnnounced: false });
    await handler(makeEvent(alarmPayload('ALARM', REFUSED_ALARM)));
    expect(quiet.markAlarmQuiet).toHaveBeenCalledWith(REFUSED_ALARM);
    quiet.wasAlarmQuiet.mockResolvedValue(true);
    await handler(makeEvent(alarmPayload('OK', REFUSED_ALARM)));
    expect(quiet.wasAlarmQuiet).toHaveBeenCalledExactlyOnceWith(REFUSED_ALARM);
    quiet.wasAlarmQuiet.mockResolvedValue(false);
    await handler(makeEvent(alarmPayload('OK', REFUSED_ALARM)));
    expect(quiet.wasAlarmQuiet).toHaveBeenCalledTimes(2);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('leaves the quiet flag alone on a stage that does not relay the alarm', async () => {
    resource.App.stage = 'dev';
    await handler(makeEvent(alarmPayload('OK', 'bike4mind-dev-refused-request-burst')));
    expect(quiet.wasAlarmQuiet).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('does not mark the alarm quiet when another invocation already posted it', async () => {
    refusedDetail.refusedRequestBurstNotice.mockResolvedValue({ post: false, alreadyAnnounced: true });
    await handler(makeEvent(alarmPayload('ALARM', REFUSED_ALARM)));
    expect(fetchMock).not.toHaveBeenCalled();
    expect(quiet.markAlarmQuiet).not.toHaveBeenCalled();
  });

  it('gives the claims back when a refused-request post fails', async () => {
    fetchMock.mockResolvedValue({ ok: false, status: 500, statusText: 'Unavailable' });
    await expect(handler(makeEvent(alarmPayload('ALARM', REFUSED_ALARM)))).rejects.toThrow('Slack webhook failed');
    expect(refusedDetail.settle).toHaveBeenCalledExactlyOnceWith(false);
  });

  it('rechecks an active refused-request alarm on its schedule', async () => {
    await handler({ recheck: 'refused-request-burst' });
    expect(refusedDetail.refusedRequestBurstNotice).not.toHaveBeenCalled();

    recheck.activeRefusedRequestAlarm.mockResolvedValue(JSON.parse(alarmPayload('ALARM', REFUSED_ALARM)));
    await handler({ recheck: 'refused-request-burst' });
    expect(refusedDetail.refusedRequestBurstNotice.mock.calls[0][1]).toMatchObject({ recheck: true });
    expect(fetchMock).toHaveBeenCalledOnce();

    refusedDetail.refusedRequestBurstNotice.mockResolvedValue({ post: false, alreadyAnnounced: false });
    await handler({ recheck: 'refused-request-burst' });
    expect(fetchMock).toHaveBeenCalledOnce();
    // The alarm itself was posted, so it is not a quiet one.
    expect(quiet.markAlarmQuiet).not.toHaveBeenCalled();
  });

  it('lists the accounts on a new-account API key alarm', async () => {
    await handler(makeEvent(alarmPayload('ALARM', 'bike4mind-production-NewAccountApiKeys')));
    expect(keysDetail.newAccountKeysSection).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ AlarmName: 'bike4mind-production-NewAccountApiKeys' }),
      { appUrl: 'https://app.bike4mind.com' }
    );
    expect(detail.lookupAlarmSpenders).not.toHaveBeenCalled();
    const body = JSON.parse(fetchMock.mock.calls[0][1].body as string);
    expect(JSON.stringify(body.attachments)).toContain('*Accounts that made the keys*');
  });

  it('does not look accounts up for other alarms, resolutions, or alarms this stage drops', async () => {
    await handler(makeEvent(alarmPayload('ALARM')));
    await handler(makeEvent(alarmPayload('OK', YOUNG_ACCOUNT_ALARM)));
    await handler(makeEvent(alarmPayload('OK', 'bike4mind-production-refused-request-burst')));
    await handler(makeEvent(alarmPayload('OK', 'bike4mind-production-NewAccountApiKeys')));
    resource.App.stage = 'dev';
    await handler(makeEvent(alarmPayload('ALARM', 'bike4mind-dev-test-alarm')));
    expect(detail.lookupAlarmSpenders).not.toHaveBeenCalled();
    expect(providerDetail.providerSpendSection).not.toHaveBeenCalled();
    expect(refusedDetail.refusedRequestBurstNotice).not.toHaveBeenCalled();
    expect(keysDetail.newAccountKeysSection).not.toHaveBeenCalled();
    // The alarm, and the recoveries of the two page-level ones.
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('posts an explained message when alarm transitions to ALARM state', async () => {
    await handler(makeEvent(alarmPayload('ALARM')));
    expect(fetchMock).toHaveBeenCalledOnce();
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('https://hooks.slack.example/webhook');
    expect(init.method).toBe('POST');
    const body = JSON.parse(init.body as string);
    expect(body.text).toContain('Test alarm');
    expect(JSON.stringify(body.blocks)).toContain(':warning: Production warning: Test alarm');
    expect(JSON.stringify(body.attachments)).toContain('Test alarm description');
    expect(JSON.stringify(body.attachments)).toContain('bike4mind-production-test-alarm');
  });

  it('posts nothing when a warning-level alarm returns to OK', async () => {
    await handler(makeEvent(alarmPayload('OK')));
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('posts a resolved message when a page-level alarm returns to OK', async () => {
    await handler(makeEvent(alarmPayload('OK', 'bike4mind-production-signup-code-send-burst')));
    expect(fetchMock).toHaveBeenCalledOnce();
    const body = JSON.parse(fetchMock.mock.calls[0][1].body as string);
    expect(body.text).toBe(':white_check_mark: Resolved: Sign-in code emails spiking');
    expect(body.blocks).toBeUndefined();
    expect(body.attachments[0].color).toBe('#2EB67D');
  });

  it('posts to the alarms channel when SLACK_ALARMS_WEBHOOK_URL is set', async () => {
    resource.SLACK_ALARMS_WEBHOOK_URL = { value: 'https://hooks.slack.example/alarms' };
    await handler(makeEvent(alarmPayload('ALARM')));
    expect(fetchMock.mock.calls[0][0]).toBe('https://hooks.slack.example/alarms');
  });

  it('posts cost alarms and their resolutions to the cost channel when its secret is set', async () => {
    resource.SLACK_ALARMS_WEBHOOK_URL = { value: 'https://hooks.slack.example/alarms' };
    resource.SLACK_COST_ALARMS_WEBHOOK_URL = { value: 'https://hooks.slack.example/cost' };
    await handler(makeEvent(alarmPayload('ALARM', SPEND_ALARM)));
    await handler(makeEvent(alarmPayload('OK', SPEND_ALARM)));
    await handler(makeEvent(alarmPayload('ALARM')));
    expect(fetchMock.mock.calls.map(call => call[0])).toEqual([
      'https://hooks.slack.example/cost',
      'https://hooks.slack.example/cost',
      'https://hooks.slack.example/alarms',
    ]);
    expect(JSON.stringify(JSON.parse(fetchMock.mock.calls[0][1].body as string).attachments)).toContain(
      'category cost'
    );
  });

  it('keeps cost alarms on the alarms channel when the cost secret is unset or the placeholder', async () => {
    resource.SLACK_ALARMS_WEBHOOK_URL = { value: 'https://hooks.slack.example/alarms' };
    await handler(makeEvent(alarmPayload('ALARM', SPEND_ALARM)));
    resource.SLACK_COST_ALARMS_WEBHOOK_URL = { value: 'not-configured' };
    await handler(makeEvent(alarmPayload('ALARM', SPEND_ALARM)));
    expect(fetchMock.mock.calls.map(call => call[0])).toEqual([
      'https://hooks.slack.example/alarms',
      'https://hooks.slack.example/alarms',
    ]);
  });

  it('suppresses INSUFFICIENT_DATA transitions and an OK that follows one', async () => {
    await handler(makeEvent(alarmPayload('INSUFFICIENT_DATA')));
    await handler(makeEvent(alarmPayload('OK', 'bike4mind-production-test-alarm', 'INSUFFICIENT_DATA')));
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('skips records with non-JSON SNS message payloads', async () => {
    await handler(makeEvent('not-json'));
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('skips JSON payloads that are not alarms', async () => {
    await handler(makeEvent(JSON.stringify({ hello: 'world' })));
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('throws when the Slack webhook returns a non-ok response', async () => {
    fetchMock.mockResolvedValue({ ok: false, status: 500, statusText: 'Internal Server Error' });
    await expect(handler(makeEvent(alarmPayload('ALARM')))).rejects.toThrow('Slack webhook failed: 500');
  });
  it.each(['http', 'timeout'])(
    'retries the base alarm after an unconfirmed %s triage post without resending recommendations',
    async failure => {
      const recommendation = {
        key: 'batch',
        queueLabel: 'fixture',
        suggestionIds: ['one'],
        section: 'Fixture recommendation',
      };
      triage.collect.mockResolvedValueOnce(recommendation).mockResolvedValue(null);
      if (failure === 'http') fetchMock.mockResolvedValueOnce({ ok: false, status: 500, statusText: 'Unavailable' });
      else fetchMock.mockRejectedValueOnce(new Error('timeout'));
      const event = makeEvent(alarmPayload('ALARM'));
      await expect(handler(event)).rejects.toThrow('not confirmed');
      expect(triage.finish).toHaveBeenCalledWith(recommendation, false);
      await handler(event);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(fetchMock.mock.calls[0][1].body).toContain('Fixture recommendation');
      expect(fetchMock.mock.calls[1][1].body).not.toContain('Fixture recommendation');
    }
  );
  it('posts the base alarm without recommendations when the pre-send switch is off', async () => {
    triage.collect.mockResolvedValue({ section: 'Fixture recommendation' });
    triage.notify.mockResolvedValue(false);
    await handler(makeEvent(alarmPayload('ALARM')));
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(fetchMock.mock.calls[0][1].body).not.toContain('Fixture recommendation');
  });
});
