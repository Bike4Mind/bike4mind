import { randomUUID } from 'node:crypto';
import type { MainStreamEvent } from '../localHost/localSessions';
import {
  EDIT_TOOLS,
  MAX_DURATION_MS,
  clampDuration,
  isActivityId,
  toolCategory,
  type ActivityEvent,
} from './activityContract';
import type { RepositoryName } from './repository';
import { toReplyUsage, usageTotals, type UsageTotals } from './replyUsage';

export interface ActivityRecorderDeps {
  /** False while consent is off or no key is set; nothing is derived or looked up then. */
  enabled(): boolean;
  record(events: ActivityEvent[]): void;
  /** The repository a conversation works in, or null. */
  repositoryFor(sessionId: string): Promise<RepositoryName | null>;
  /** The model a conversation is on, or null. Asked when a reply starts. */
  modelFor(sessionId: string): Promise<string | null>;
  /**
   * When this process began recording (ms since the epoch). A tool call that ended before it was
   * either recorded by the app's previous run or ran while the app was closed; see observe.
   */
  recordingSince: number;
  now?(): number;
  newId?(): string;
}

interface OpenTurn {
  sessionId: string;
  messageId: string;
  startedAt: number;
  edited: boolean;
  model: Promise<string | null>;
  /** Where this run began, from the stream's `start`: a resumed run reports only what it added. */
  base: UsageTotals;
  /** The latest running total the stream reported, kept for a reply that ends in an error. */
  usage: UsageTotals | null;
}

/**
 * Turns the chat stream into Fleet activity: one `session` event per reply with its duration,
 * the model and the tokens and credits it used, one `tool` event per tool call by category, and
 * one `repository` event per reply in a project whose origin remote names a repository.
 *
 * Metadata only. A reply's text, a tool's name, input and output, and every path stay here.
 */
export class ActivityRecorder {
  private readonly turns = new Map<string, OpenTurn>();
  /**
   * The tool calls recorded per reply in this run. Following a turn again after a lost resume
   * replays it from its `start`, so an event seen twice is recorded once.
   */
  private readonly recordedTools = new Map<string, { seenAt: number; callIds: Set<string> }>();

  constructor(private readonly deps: ActivityRecorderDeps) {}

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  private id(): string {
    return this.deps.newId?.() ?? randomUUID();
  }

  /**
   * Fleet records what this computer's host runs, from main: with the host in the local daemon a
   * reply outlives an app restart. The reply is timed from the host's `startedAt`, and only tool
   * calls that ended since `recordingSince` count, so a relaunch records nothing twice. What ran
   * entirely while the app was closed is not recorded; that needs recording in the host itself.
   * Compares the host's clock with this process's: the same machine for the local host.
   */
  observe(event: MainStreamEvent): void {
    if (!this.deps.enabled()) {
      this.turns.clear();
      return;
    }
    if (!isActivityId(event.sessionId)) return;

    if (event.type === 'start') {
      // A replayed start keeps the turn it opened.
      if (this.turns.has(event.messageId)) return;
      this.prune();
      this.turns.set(event.messageId, {
        sessionId: event.sessionId,
        messageId: event.messageId,
        startedAt: event.startedAt,
        edited: false,
        model: this.deps.modelFor(event.sessionId).catch(() => null),
        base: usageTotals(event.baseUsage),
        usage: null,
      });
      return;
    }

    if (event.type === 'usage') {
      const turn = this.turns.get(event.messageId);
      if (turn) turn.usage = usageTotals(event.usage);
      return;
    }

    if (event.type === 'tool-end') {
      const { call } = event;
      if (call.status === 'done' && EDIT_TOOLS.has(call.name)) {
        const turn = this.turns.get(event.messageId);
        if (turn) turn.edited = true;
      }
      if (call.startedAt === undefined || call.endedAt === undefined || call.status === 'denied') return;
      if (call.endedAt < this.deps.recordingSince) return;
      if (!this.firstSighting(event.messageId, call.id)) return;
      this.deps.record([
        {
          eventId: this.id(),
          occurredAt: new Date(call.startedAt).toISOString(),
          durationMs: clampDuration(call.endedAt - call.startedAt),
          type: 'tool',
          sessionId: event.sessionId,
          tool: { type: toolCategory(call.name) },
        },
      ]);
      return;
    }

    if (event.type === 'done' || event.type === 'error') {
      const turn = this.turns.get(event.messageId);
      this.recordedTools.delete(event.messageId);
      if (!turn) return;
      this.turns.delete(event.messageId);
      const final = event.type === 'done' ? event.usage : undefined;
      void this.closeTurn(turn, final ? usageTotals(final) : turn.usage);
    }
  }

  private async closeTurn(turn: OpenTurn, totals: UsageTotals | null): Promise<void> {
    const occurredAt = new Date(turn.startedAt).toISOString();
    const durationMs = clampDuration(this.now() - turn.startedAt);
    const usage = totals ? toReplyUsage(await turn.model, totals, turn.base) : null;
    const events: ActivityEvent[] = [
      {
        eventId: this.id(),
        occurredAt,
        durationMs,
        type: 'session',
        sessionId: turn.sessionId,
        ...(usage ? { usage } : {}),
      },
    ];
    const repository = await this.deps.repositoryFor(turn.sessionId).catch(() => null);
    if (repository) {
      events.push({
        eventId: this.id(),
        occurredAt,
        durationMs,
        type: 'repository',
        sessionId: turn.sessionId,
        repository: { ...repository, action: turn.edited ? 'edit' : 'view' },
      });
    }
    if (this.deps.enabled()) this.deps.record(events);
  }

  private firstSighting(messageId: string, callId: string): boolean {
    const reply = this.recordedTools.get(messageId) ?? { seenAt: this.now(), callIds: new Set<string>() };
    this.recordedTools.set(messageId, reply);
    if (reply.callIds.has(callId)) return false;
    reply.callIds.add(callId);
    return true;
  }

  /** A reply that never reported an end must not hold its entry forever. */
  private prune(): void {
    const cutoff = this.now() - MAX_DURATION_MS;
    for (const [messageId, turn] of this.turns) {
      if (turn.startedAt < cutoff) this.turns.delete(messageId);
    }
    for (const [messageId, reply] of this.recordedTools) {
      if (reply.seenAt < cutoff) this.recordedTools.delete(messageId);
    }
  }
}
