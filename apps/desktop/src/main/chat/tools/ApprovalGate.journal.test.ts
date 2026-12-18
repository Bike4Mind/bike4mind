import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SessionStore } from '../SessionStore';
import { sessionScopeKey, type SessionScope } from '../sessionScope';
import { ApprovalGate, type ApprovalRequestOptions } from './ApprovalGate';
import { type ApprovalJournalStore, openedLine, readApprovalJournal, settledLine } from './approvalJournal';

/** A journal kept in memory, recording each operation in the order the gate made it. */
function memoryJournal(): ApprovalJournalStore & { text: Map<string, string>; operations: string[] } {
  const text = new Map<string, string>();
  const operations: string[] = [];
  return {
    text,
    operations,
    appendApprovalJournal: async (sessionId, lines) => {
      operations.push(`append ${sessionId}`);
      text.set(sessionId, (text.get(sessionId) ?? '') + lines);
    },
    deleteApprovalJournal: async sessionId => {
      operations.push(`delete ${sessionId}`);
      text.delete(sessionId);
    },
  };
}

function ask(gate: ApprovalGate, sessionId: string, options: ApprovalRequestOptions = { tool: 'bash_execute' }) {
  const controller = new AbortController();
  let approvalId = '';
  const settled = gate.request(sessionId, `key-${Math.random()}`, controller.signal, id => (approvalId = id), options);
  return { settled, controller, approvalId: () => approvalId };
}

const openIn = (journal: { text: Map<string, string> }, sessionId: string) =>
  readApprovalJournal(journal.text.get(sessionId) ?? '').open;

describe('ApprovalGate approval journal', () => {
  it('journals a card while it is open, and deletes the journal once nothing is open', async () => {
    const journal = memoryJournal();
    const gate = new ApprovalGate(undefined, undefined, undefined, journal);

    const first = ask(gate, 's1');
    const second = ask(gate, 's1', { tool: 'ask_user', question: true });
    await gate.flush('s1');
    expect(openIn(journal, 's1')).toEqual([
      expect.objectContaining({ approvalId: first.approvalId(), tool: 'bash_execute', question: false }),
      expect.objectContaining({ approvalId: second.approvalId(), tool: 'ask_user', question: true }),
    ]);

    gate.resolve(first.approvalId(), { decision: 'once' });
    await first.settled;
    await gate.flush('s1');
    expect(openIn(journal, 's1').map(entry => entry.approvalId)).toEqual([second.approvalId()]);

    second.controller.abort();
    await second.settled;
    await gate.flush('s1');
    expect(journal.text.has('s1')).toBe(false);
    expect(journal.operations).toEqual(['append s1', 'append s1', 'append s1', 'delete s1']);
  });

  it('shows the card before its journal line is written, and answers it the same way', async () => {
    let release: () => void = () => undefined;
    const held = new Promise<void>(resolve => (release = resolve));
    const journal: ApprovalJournalStore = { appendApprovalJournal: () => held, deleteApprovalJournal: async () => {} };
    const gate = new ApprovalGate(undefined, undefined, undefined, journal);
    const announced = vi.fn();

    const settled = gate.request('s1', 'key', new AbortController().signal, announced, { tool: 'bash_execute' });
    expect(announced).toHaveBeenCalledTimes(1);
    gate.resolve(announced.mock.calls[0][0] as string, { decision: 'once' });

    await expect(settled).resolves.toMatchObject({ decision: 'once', settledBy: 'user', asked: true });
    release();
  });

  it('writes nothing for a card closed before anyone was shown it', async () => {
    const journal = memoryJournal();
    const gate = new ApprovalGate(undefined, undefined, undefined, journal);
    const controller = new AbortController();
    controller.abort();

    await gate.request('s1', 'key', controller.signal, () => undefined, { tool: 'bash_execute' });
    await gate.flush('s1');

    expect(journal.operations).toEqual([]);
  });

  it('keeps a card the app quit under, for the next start to report', async () => {
    const journal = memoryJournal();
    const gate = new ApprovalGate(undefined, undefined, undefined, journal);
    const card = ask(gate, 's1');
    await gate.flush('s1');

    gate.dispose();
    await card.settled;
    await gate.flush('s1');

    expect(openIn(journal, 's1').map(entry => entry.approvalId)).toEqual([card.approvalId()]);
  });

  it('deletes the journal with the conversation', async () => {
    const journal = memoryJournal();
    const gate = new ApprovalGate(undefined, undefined, undefined, journal);
    const card = ask(gate, 's1');
    await gate.flush('s1');

    await gate.forgetSession('s1');
    await card.settled;

    expect(journal.text.has('s1')).toBe(false);
    expect(journal.operations.at(-1)).toBe('delete s1');
  });

  it('still answers the card when the journal cannot be written', async () => {
    const warn = vi.fn();
    const failing: ApprovalJournalStore = {
      appendApprovalJournal: async () => {
        throw new Error('disk full');
      },
      deleteApprovalJournal: async () => {
        throw new Error('disk full');
      },
    };
    const gate = new ApprovalGate(undefined, undefined, warn, failing);
    const card = ask(gate, 's1');

    gate.resolve(card.approvalId(), { decision: 'once' });
    await expect(card.settled).resolves.toMatchObject({ decision: 'once' });
    await gate.flush('s1');
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('approval journal'));
  });

  describe('in SessionStore', () => {
    let root: string | undefined;
    afterEach(async () => {
      if (root) await rm(root, { recursive: true, force: true });
    });

    it('keeps the journal beside the conversation, in its scope folder', async () => {
      root = await mkdtemp(join(tmpdir(), 'b4m-journal-'));
      const scope: SessionScope = { environmentUrl: 'http://localhost:3000', accountId: 'account-one' };
      const store = new SessionStore(root, 'model', 'launch', () => scope);
      const { id } = await store.create();
      const gate = new ApprovalGate(undefined, store, undefined, store);
      const folder = join(root, sessionScopeKey(scope), '.approval-journal');

      const card = ask(gate, id);
      await gate.flush(id);
      expect(await readdir(folder)).toEqual([`${id}.jsonl`]);
      expect(readApprovalJournal(await readFile(join(folder, `${id}.jsonl`), 'utf8')).open).toHaveLength(1);

      gate.resolve(card.approvalId(), { decision: 'once' });
      await card.settled;
      await gate.flush(id);
      expect(await readdir(folder)).toEqual([]);
    });
  });
});

describe('readApprovalJournal', () => {
  const opened = (approvalId: string) =>
    openedLine({ approvalId, tool: 'bash_execute', question: false, openedAt: '2026-11-30T00:00:00Z' });

  it('counts a torn or foreign line instead of throwing', () => {
    expect(readApprovalJournal(`${opened('a1')}{"opened":"a2","to`)).toEqual({
      open: [expect.objectContaining({ approvalId: 'a1' })],
      unreadable: 1,
    });
    expect(readApprovalJournal('{"something":"else"}\nnot json\n').unreadable).toBe(2);
  });

  it('ignores a settle for a card it never saw open', () => {
    expect(readApprovalJournal(settledLine('a1') + opened('a2'))).toEqual({
      open: [expect.objectContaining({ approvalId: 'a2' })],
      unreadable: 0,
    });
  });
});
