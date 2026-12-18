import { describe, expect, it } from 'vitest';
import { MAX_INCIDENT_UPDATES, parseSourceFile, type PublicBreakglass } from '@bike4mind/common/status';
import { breakGlassEntryHash } from '@bike4mind/server-utils/status/breakglass/entryHash';
import { buildBreakGlassPost, type PostInput } from './buildEntry';
import {
  PreconditionFailedError,
  isAbsentObject,
  runCheck,
  runPost,
  type BreakGlassStore,
  type CommandContext,
} from './commands';
import { makeSummary } from './__fixtures__/summary';

const ACCOUNT_ID = '0'.repeat(12);
const ARN = ['arn', 'aws'].join(':');

const NOW = Date.parse('2026-03-01T14:05:00Z');
const base: PostInput = {
  kind: 'incident',
  status: 'investigating',
  impact: 'major',
  title: 'Chat is down',
  body: 'We are looking into failed chat replies.',
  components: ['chat:major_outage'],
};
const build = (input: Partial<PostInput> = {}, summary = makeSummary(NOW), current: PublicBreakglass | null = null) =>
  buildBreakGlassPost({ ...base, ...input }, { nowMs: NOW, summary, current });

function errorsOf(result: ReturnType<typeof build>): string[] {
  return result.ok ? [] : result.errors;
}

describe('buildBreakGlassPost', () => {
  it('builds an entry the strict schema and the page accept', () => {
    const result = build({ startedAt: '2026-03-01T21:30:00+08:00' });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.entry).toMatchObject({
      startedAt: '2026-03-01T13:30:00Z',
      updatedAt: '2026-03-01T14:05:00Z',
      writtenSeq: 1,
    });
    expect(result.entry.id).toMatch(/^[a-z0-9]{10}$/);
    expect(result.entry.journalNonce).toMatch(/^[A-Za-z0-9_-]{32}$/);
    const reparsed = parseSourceFile('breakglass', { status: 200, body: JSON.stringify(result.envelope) });
    expect(reparsed.ok && reparsed.droppedEntries).toBe(0);
  });

  it.each([
    [{ startedAt: '2026-03-01T14:05:00' }, /accepted|Use 'now'/],
    [{ startedAt: '2026-02-27T14:05:00Z' }, /startedAt is outside/],
    [{ startedAt: '2026-03-01T15:05:00Z' }, /startedAt is outside/],
    [{ title: '' }, /--title is required/],
    [{ components: [] }, /At least one --component/],
    [{ components: ['nope:major_outage'] }, /Unknown component "nope"/],
    [{ components: ['chat:bad'] }, /Impact for "chat"/],
    [{ status: 'scheduled' }, /schema: entries/],
    [{ body: 'x'.repeat(4_001) }, /body: Text is 4001 characters/],
  ])('refuses %j', (input, message) => {
    expect(errorsOf(build(input)).join('\n')).toMatch(message);
  });

  it('holds a start to 15 minutes back while the summary is still fresh, as the page does', () => {
    const fresh = makeSummary(NOW, { probesAsOf: '2026-03-01T14:04:00Z' });
    expect(errorsOf(build({ startedAt: '2026-03-01T13:30:00Z' }, fresh)).join()).toMatch(/startedAt is outside/);
    expect(build({ startedAt: '2026-03-01T13:55:00Z' }, fresh).ok).toBe(true);
  });

  it('numbers above the applied seq and prunes reconciled entries', () => {
    const first = build();
    if (!first.ok) throw new Error(first.errors.join());
    const second = build({}, makeSummary(NOW, { breakglassAppliedSeq: 5 }), {
      ...first.envelope,
      entries: [{ ...first.entry, writtenSeq: 5 }],
      seq: 5,
    });
    expect(second.ok && second.envelope.entries.map(entry => entry.writtenSeq)).toEqual([6]);
  });

  it('carries the earlier entry into a follow-up', () => {
    const first = build();
    if (!first.ok) throw new Error(first.errors.join());
    const follow = build(
      { incidentId: first.entry.id, title: undefined, components: undefined, status: 'resolved', body: 'Fixed.' },
      makeSummary(NOW),
      first.envelope
    );
    expect(follow.ok && follow.entry).toMatchObject({
      id: first.entry.id,
      title: 'Chat is down',
      updateCount: 2,
      resolvedAt: '2026-03-01T14:05:00Z',
    });
    expect(follow.ok && follow.envelope.entries).toHaveLength(2);
  });

  it('carries a reconciled, pruned incident into a follow-up from the summary head', () => {
    const first = build({ startedAt: '2026-03-01T13:30:00Z' });
    if (!first.ok) throw new Error(first.errors.join());
    const { journalNonce: _nonce, writtenSeq: _seq, ...head } = first.entry;
    const summary = makeSummary(NOW, { breakglassAppliedSeq: 1, activeIncidents: [head] });
    const follow = build(
      { incidentId: first.entry.id, title: undefined, components: undefined, body: 'Still looking.' },
      summary,
      { ...first.envelope, entries: [] }
    );
    expect(follow.ok && follow.envelope.entries.map(entry => entry.writtenSeq)).toEqual([2]);
    expect(follow.ok && follow.entry).toMatchObject({
      title: 'Chat is down',
      components: [{ slug: 'chat', impact: 'major_outage' }],
      startedAt: '2026-03-01T13:30:00Z',
      updateCount: 2,
    });
  });

  it('keeps the published start in a follow-up under a fresh summary', () => {
    const first = build({ startedAt: '2026-03-01T12:05:00Z' }, makeSummary(NOW, {}, 2 * 60 * 60_000));
    if (!first.ok) throw new Error(first.errors.join());
    const { journalNonce: _nonce, writtenSeq: _seq, ...head } = first.entry;
    const summary = makeSummary(NOW, { breakglassAppliedSeq: 1, activeIncidents: [head] }, 60_000);
    const follow = build(
      { incidentId: first.entry.id, title: undefined, components: undefined, body: 'Still looking.' },
      summary,
      null
    );
    expect(follow.ok && follow.entry.startedAt).toBe('2026-03-01T12:05:00Z');
  });

  it('refuses a follow-up to an incident it cannot find', () => {
    expect(errorsOf(build({ incidentId: 'abcdefghij' })).join()).toMatch(/is not in breakglass.json/);
  });

  it('refuses a malformed --incident id', () => {
    expect(errorsOf(build({ incidentId: 'NOT-AN-ID' })).join()).toMatch(/--incident must match/);
  });

  describe('follow-up defaults', () => {
    const minor = build({ impact: 'minor' });
    if (!minor.ok) throw new Error(minor.errors.join());
    const followUp = (input: Partial<PostInput>) =>
      build(
        { incidentId: minor.entry.id, kind: undefined, status: undefined, impact: undefined, ...input },
        makeSummary(NOW),
        minor.envelope
      );

    it('keeps the earlier impact and kind when only the status changes', () => {
      const result = followUp({ status: 'resolved', body: 'Fixed.' });
      expect(result.ok && result.entry).toMatchObject({ kind: 'incident', status: 'resolved', impact: 'minor' });
    });

    it('refuses a kind that differs from the incident being updated', () => {
      expect(errorsOf(followUp({ kind: 'maintenance', status: 'completed' })).join()).toMatch(
        /--kind maintenance differs/
      );
    });

    it('ignores entries at or below the applied seq in favour of the summary head', () => {
      const { journalNonce: _nonce, writtenSeq: _seq, ...head } = minor.entry;
      const summary = makeSummary(NOW, {
        breakglassAppliedSeq: 1,
        activeIncidents: [{ ...head, title: 'Retitled by an admin' }],
      });
      const result = build(
        { incidentId: minor.entry.id, title: undefined, components: undefined },
        summary,
        minor.envelope
      );
      expect(result.ok && result.entry.title).toBe('Retitled by an admin');
    });

    it('refuses a follow-up past the update cap', () => {
      const { journalNonce: _nonce, writtenSeq: _seq, ...head } = minor.entry;
      const summary = makeSummary(NOW, {
        breakglassAppliedSeq: 1,
        activeIncidents: [{ ...head, updateCount: MAX_INCIDENT_UPDATES }],
      });
      const result = build({ incidentId: minor.entry.id }, summary, { ...minor.envelope, entries: [] });
      expect(errorsOf(result).join()).toMatch(/maximum 200 updates/);
    });
  });

  describe('maintenance', () => {
    const scheduledStart = '2026-03-01T16:00:00Z';
    const scheduledEnd = '2026-03-01T17:00:00Z';
    const maintenance = (input: Partial<PostInput> = {}, current: PublicBreakglass | null = null) =>
      build(
        {
          kind: 'maintenance',
          status: 'scheduled',
          impact: 'none',
          title: 'Chat upgrade',
          body: 'Chat will be briefly unavailable.',
          scheduledStartAt: scheduledStart,
          scheduledEndAt: scheduledEnd,
          ...input,
        },
        makeSummary(NOW),
        current
      );

    it('builds a scheduled window the strict schema accepts', () => {
      const result = maintenance();
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.entry).toMatchObject({
        kind: 'maintenance',
        status: 'scheduled',
        scheduledStartAt: scheduledStart,
        scheduledEndAt: scheduledEnd,
        resolvedAt: null,
        completedEarlyAt: null,
      });
      const reparsed = parseSourceFile('breakglass', { status: 200, body: JSON.stringify(result.envelope) });
      expect(reparsed.ok && reparsed.droppedEntries).toBe(0);
    });

    it('completes early on a follow-up that keeps the window', () => {
      const first = maintenance();
      if (!first.ok) throw new Error(first.errors.join());
      const done = build(
        {
          incidentId: first.entry.id,
          kind: undefined,
          impact: undefined,
          title: undefined,
          components: undefined,
          status: 'completed',
          body: 'Done early.',
        },
        makeSummary(NOW),
        first.envelope
      );
      expect(done.ok && done.entry).toMatchObject({
        kind: 'maintenance',
        status: 'completed',
        scheduledStartAt: scheduledStart,
        scheduledEndAt: scheduledEnd,
        completedEarlyAt: '2026-03-01T14:05:00Z',
        resolvedAt: null,
      });
    });

    it('refuses a window more than 30 days ahead', () => {
      expect(errorsOf(maintenance({ scheduledEndAt: '2026-05-01T00:00:00Z' })).join()).toMatch(
        /scheduledEndAt is outside/
      );
    });
  });

  it('asks for --ack on a text warning and accepts it once acknowledged', () => {
    const body = 'Tracked in OPS-1234';
    expect(errorsOf(build({ body })).join()).toMatch(/--ack ticket/);
    expect(build({ body, acknowledged: ['ticket'] }).ok).toBe(true);
  });

  it('refuses a breakglass.json over the size cap', () => {
    const first = build();
    if (!first.ok) throw new Error(first.errors.join());
    const current: PublicBreakglass = {
      ...first.envelope,
      seq: 2_000,
      entries: Array.from({ length: 400 }, (_, index) => ({
        ...first.entry,
        id: `filler${String(index).padStart(4, '0')}`,
        writtenSeq: 1_000 + index,
      })),
    };
    expect(errorsOf(build({}, makeSummary(NOW), current)).join()).toMatch(/over the \d+ cap/);
  });
});

function fakeStore(summaryBody: string, breakglass: PublicBreakglass | null) {
  const objects = new Map<string, { body: string; etag: string }>();
  objects.set('snap/data/v1/summary.json', { body: summaryBody, etag: '"s"' });
  if (breakglass) objects.set('snap/data/v1/breakglass.json', { body: JSON.stringify(breakglass), etag: '"b1"' });
  const puts: { bucket: string; key: string; body: string }[] = [];
  const store: BreakGlassStore = {
    async get(bucket, key) {
      return objects.get(`${bucket}/${key}`) ?? null;
    },
    async put(bucket, key, body, condition) {
      const existing = objects.get(`${bucket}/${key}`);
      if (condition.ifNoneMatch && existing) throw new PreconditionFailedError(key);
      if (condition.ifMatch && existing?.etag !== condition.ifMatch) throw new PreconditionFailedError(key);
      puts.push({ bucket, key, body });
      objects.set(`${bucket}/${key}`, { body, etag: `"${puts.length}"` });
    },
  };
  return { store, puts };
}

function commandContext(store: BreakGlassStore, lines: string[]): CommandContext {
  return {
    store,
    snapshotBucket: 'snap',
    privateBucket: 'priv',
    identity: { actorId: `${ARN}:iam::${ACCOUNT_ID}:user/alice`, iamUserName: 'alice' },
    now: () => NOW,
    log: line => lines.push(line),
    timeZone: 'Asia/Manila',
  };
}

describe('runPost', () => {
  const summaryBody = JSON.stringify(makeSummary(NOW));

  it('writes nothing on a dry run, and prints UTC and local times', async () => {
    const { store, puts } = fakeStore(summaryBody, null);
    const lines: string[] = [];
    expect(await runPost(base, true, commandContext(store, lines))).toBe(0);
    expect(puts).toEqual([]);
    expect(lines.join('\n')).toMatch(/written: 2026-03-01T14:05:00Z \(local: .*GMT\+8\)/);
  });

  it('still refuses a clamp violation on a dry run, with no write', async () => {
    const { store, puts } = fakeStore(summaryBody, null);
    const lines: string[] = [];
    expect(await runPost({ ...base, startedAt: '2026-02-01T00:00:00Z' }, true, commandContext(store, lines))).toBe(2);
    expect(puts).toEqual([]);
  });

  it('writes the journal under the operator prefix, then breakglass.json', async () => {
    const { store, puts } = fakeStore(summaryBody, null);
    expect(await runPost(base, false, commandContext(store, []))).toBe(0);
    expect(puts.map(put => `${put.bucket}/${put.key}`)).toEqual([
      expect.stringMatching(/^priv\/breakglass\/journal\/alice\/20260301T140500Z-[A-Za-z0-9_-]{32}\.json$/),
      'snap/data/v1/breakglass.json',
    ]);
    const journal = JSON.parse(puts[0].body);
    const envelope = JSON.parse(puts[1].body) as PublicBreakglass;
    expect(journal.actorId).toBe(`${ARN}:iam::${ACCOUNT_ID}:user/alice`);
    expect(journal.entryHash).toBe(breakGlassEntryHash(envelope.entries[0]));
    expect(puts[0].key).toContain(envelope.entries[0].journalNonce);
  });

  it('re-reads and retries when breakglass.json changed underneath', async () => {
    const { store, puts } = fakeStore(summaryBody, null);
    let raced = false;
    const racing: BreakGlassStore = {
      get: store.get,
      async put(bucket, key, body, condition) {
        if (key.endsWith('breakglass.json') && !raced) {
          raced = true;
          throw new PreconditionFailedError(key);
        }
        return store.put(bucket, key, body, condition);
      },
    };
    expect(await runPost(base, false, commandContext(racing, []))).toBe(0);
    expect(puts.filter(put => put.key.endsWith('breakglass.json'))).toHaveLength(1);
    expect(puts.filter(put => put.key.startsWith('breakglass/journal/'))).toHaveLength(2);
  });

  it('treats a 412 whose re-read already holds the sent entry as posted', async () => {
    const { store, puts } = fakeStore(summaryBody, null);
    const lost: BreakGlassStore = {
      get: store.get,
      async put(bucket, key, body, condition) {
        await store.put(bucket, key, body, condition);
        if (key.endsWith('breakglass.json')) throw new PreconditionFailedError(key);
      },
    };
    expect(await runPost(base, false, commandContext(lost, []))).toBe(0);
    expect(puts.filter(put => put.key.endsWith('breakglass.json'))).toHaveLength(1);
  });
});

describe('runPost refusals', () => {
  const summaryBody = JSON.stringify(makeSummary(NOW));

  it('refuses when summary.json is missing', async () => {
    const { store, puts } = fakeStore(summaryBody, null);
    const noSummary: BreakGlassStore = {
      ...store,
      get: async (bucket, key) => (key.endsWith('summary.json') ? null : store.get(bucket, key)),
    };
    await expect(runPost(base, false, commandContext(noSummary, []))).rejects.toThrow(/summary.json not found/);
    expect(puts).toEqual([]);
  });

  it('refuses when summary.json does not parse', async () => {
    const { store, puts } = fakeStore('{"schemaVersion":1}', null);
    await expect(runPost(base, false, commandContext(store, []))).rejects.toThrow(/summary.json does not parse/);
    expect(puts).toEqual([]);
  });

  it('refuses to overwrite a breakglass.json it cannot parse', async () => {
    const { store, puts } = fakeStore(summaryBody, null);
    const corrupt: BreakGlassStore = {
      ...store,
      get: async (bucket, key) =>
        key.endsWith('breakglass.json') ? { body: '{"entries":3}', etag: '"b"' } : store.get(bucket, key),
    };
    await expect(runPost(base, false, commandContext(corrupt, []))).rejects.toThrow(/fix it before posting/);
    expect(puts).toEqual([]);
  });

  it('gives up with a failure exit after repeated precondition failures', async () => {
    const { store } = fakeStore(summaryBody, null);
    const lines: string[] = [];
    const always: BreakGlassStore = {
      get: store.get,
      async put(bucket, key, body, condition) {
        if (key.endsWith('breakglass.json')) throw new PreconditionFailedError(key);
        return store.put(bucket, key, body, condition);
      },
    };
    expect(await runPost(base, false, commandContext(always, lines))).toBe(1);
    expect(lines.join('\n')).toMatch(/gave up after 3 attempts/);
  });

  it('rethrows a put error that is not a precondition failure instead of retrying', async () => {
    const { store } = fakeStore(summaryBody, null);
    let attempts = 0;
    const broken: BreakGlassStore = {
      get: store.get,
      async put(bucket, key, body, condition) {
        if (!key.endsWith('breakglass.json')) return store.put(bucket, key, body, condition);
        attempts++;
        throw new Error('AccessDenied');
      },
    };
    await expect(runPost(base, false, commandContext(broken, []))).rejects.toThrow('AccessDenied');
    expect(attempts).toBe(1);
  });
});

describe('runCheck', () => {
  it('reports the operator, components and breakglass.json state, and writes nothing', async () => {
    const { store, puts } = fakeStore(JSON.stringify(makeSummary(NOW)), null);
    const lines: string[] = [];
    expect(await runCheck(commandContext(store, lines))).toBe(0);
    expect(lines).toEqual([
      `Operator: ${ARN}:iam::${ACCOUNT_ID}:user/alice`,
      'Components: chat, files',
      'breakglass.json: absent',
      'Applied seq: 0',
    ]);
    expect(puts).toEqual([]);
  });
});

describe('isAbsentObject', () => {
  it('reads a 403 on breakglass.json as absent, since operators cannot list the bucket', () => {
    expect(isAbsentObject('data/v1/breakglass.json', 403)).toBe(true);
    expect(isAbsentObject('data/v1/breakglass.json', 404)).toBe(true);
  });

  it('keeps a 403 on any other key an error', () => {
    expect(isAbsentObject('data/v1/summary.json', 403)).toBe(false);
    expect(isAbsentObject('data/v1/breakglass.json', 500)).toBe(false);
  });
});
