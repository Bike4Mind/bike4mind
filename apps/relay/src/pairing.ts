/**
 * Pairing rendezvous registry. A rendezvous is the meeting point two sockets of one account share
 * for a few minutes while two devices pair; the relay only joins the sockets and never reads what
 * they exchange. The registry is plain state with no I/O, so every bound is testable on its own.
 *
 * Lifecycle of one rendezvous, keyed by (account, id):
 * - the first socket waits, for at most `waitMs`;
 * - the second socket completes it, and the pair has `sessionMs` to finish;
 * - once completed it is spent: the id stays refused until `waitMs` after it was created (the
 *   lifetime of the one-time secret it was minted with), so a code can be used by one pair only.
 */

/** 16 to 48 random bytes as unpadded base64url; the id is unguessable and doubles as a routing key. */
export const RENDEZVOUS_ID_PATTERN = /^[A-Za-z0-9_-]{22,64}$/;

export type PairingLimits = {
  /** How long the first socket waits for its peer. */
  waitMs: number;
  /** How long a completed pair has to finish. */
  sessionMs: number;
  /** Rendezvous the registry tracks at once, spent ones included. */
  maxRendezvous: number;
  /** Rendezvous one account may track at once, spent ones included. */
  maxRendezvousPerAccount: number;
};

export type JoinOutcome<T> =
  | { kind: 'waiting' }
  | { kind: 'matched'; peer: T }
  /** The id already has two sockets, or was used by a pair that has since left. */
  | { kind: 'busy' }
  | { kind: 'full' };

type Rendezvous<T> = {
  userId: string;
  members: T[];
  createdAt: number;
  /** When the members are closed for taking too long; moves out once the pair completes. */
  deadline: number;
  /** After this a spent rendezvous with no members left is forgotten. */
  spentUntil: number;
  spent: boolean;
};

const keyOf = (userId: string, id: string) => `${userId}\u0000${id}`;

export class PairingRegistry<T> {
  readonly #records = new Map<string, Rendezvous<T>>();
  readonly #perAccount = new Map<string, number>();
  readonly #limits: PairingLimits;

  constructor(limits: PairingLimits) {
    this.#limits = limits;
  }

  /**
   * `isLive` says whether a waiting member can still receive: a socket the peer already started
   * closing must not be matched, or the code would be spent on a pair that cannot form.
   */
  join(
    userId: string,
    id: string,
    member: T,
    nowMs: number,
    isLive: (member: T) => boolean = () => true
  ): JoinOutcome<T> {
    const key = keyOf(userId, id);
    const record = this.#records.get(key);
    if (record && !record.spent && record.members.length === 1 && !isLive(record.members[0] as T)) {
      record.members = [member];
      return { kind: 'waiting' };
    }
    if (!record) {
      const accountCount = this.#perAccount.get(userId) ?? 0;
      if (this.#records.size >= this.#limits.maxRendezvous || accountCount >= this.#limits.maxRendezvousPerAccount) {
        return { kind: 'full' };
      }
      this.#perAccount.set(userId, accountCount + 1);
      this.#records.set(key, {
        userId,
        members: [member],
        createdAt: nowMs,
        deadline: nowMs + this.#limits.waitMs,
        spentUntil: nowMs + this.#limits.waitMs,
        spent: false,
      });
      return { kind: 'waiting' };
    }
    const [peer] = record.members;
    if (record.spent || !peer) return { kind: 'busy' };
    record.members.push(member);
    record.spent = true;
    record.deadline = nowMs + this.#limits.sessionMs;
    return { kind: 'matched', peer };
  }

  /**
   * Removes a member. Returns the members still joined, which the caller closes: a pair ends when
   * either side leaves. A rendezvous nobody completed is forgotten at once so its owner can retry;
   * a spent one is remembered until its code could no longer be valid.
   */
  leave(userId: string, id: string, member: T): T[] {
    const key = keyOf(userId, id);
    const record = this.#records.get(key);
    if (!record) return [];
    const index = record.members.indexOf(member);
    if (index === -1) return [];
    record.members.splice(index, 1);
    const remaining = [...record.members];
    if (!record.spent && remaining.length === 0) this.#forget(key, record);
    return remaining;
  }

  /** Members whose rendezvous timed out, for the caller to close; forgets spent ones whose code has expired. */
  sweep(nowMs: number): T[] {
    const timedOut: T[] = [];
    for (const [key, record] of this.#records) {
      if (record.members.length > 0) {
        if (nowMs >= record.deadline) timedOut.push(...record.members);
      } else if (nowMs >= record.spentUntil) {
        this.#forget(key, record);
      }
    }
    return timedOut;
  }

  get size(): number {
    return this.#records.size;
  }

  #forget(key: string, record: Rendezvous<T>): void {
    this.#records.delete(key);
    const remaining = (this.#perAccount.get(record.userId) ?? 1) - 1;
    if (remaining > 0) this.#perAccount.set(record.userId, remaining);
    else this.#perAccount.delete(record.userId);
  }
}
