import mongoose from 'mongoose';
import {
  TOOL_OUTPUT_RETENTION,
  type ToolOutputRetentionRegistry,
  redactTurnScopedAgentState,
  redactTurnScopedAgentSteps,
  redactTurnScopedFunctionCalls,
  redactTurnScopedMessages,
} from '@bike4mind/common';

/**
 * Enforces turn-scoped tool-output retention (toolOutputRetention.ts in @bike4mind/common) at the
 * model layer, so every writer of a quest or an agent run (present or future) is covered, not
 * only the ones that remember to redact. Only the stored copy changes; callers keep the raw
 * output in memory for the rest of the turn or run.
 */

type Fields = Record<string, unknown>;
type Redactor = (value: unknown) => unknown;
/** Dotted update path -> redactor for the value written at that path. */
type Redactors = Readonly<Record<string, Redactor>>;

function isFields(value: unknown): value is Fields {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function redactFields(fields: Fields, redactors: Redactors): Fields {
  let next: Fields | undefined;
  for (const [path, redact] of Object.entries(redactors)) {
    if (!(path in fields)) continue;
    const redacted = redact(fields[path]);
    if (redacted === fields[path]) continue;
    next ??= { ...fields };
    next[path] = redacted;
  }
  return next ?? fields;
}

/** A `$push` value: one element, or `{ $each: [...] }`. Each element is redacted as a one-item array. */
function redactPushFields(fields: Fields, redactors: Redactors): Fields {
  let next: Fields | undefined;
  for (const [path, redact] of Object.entries(redactors)) {
    if (!(path in fields)) continue;
    const value = fields[path];
    const redacted =
      isFields(value) && Array.isArray(value.$each)
        ? { ...value, $each: redact(value.$each) }
        : (redact([value]) as unknown[])[0];
    next ??= { ...fields };
    next[path] = redacted;
  }
  return next ?? fields;
}

/**
 * `update` with each value at a redactor's path redacted, whether it sits at the top level (an
 * implicit `$set`), under `$set`, or under `$push` (array paths). Returns the input when nothing
 * changes.
 */
export function redactUpdate(update: Fields, redactors: Redactors, arrayPaths: readonly string[] = []): Fields {
  let next = redactFields(update, redactors);
  const set = update.$set;
  if (isFields(set)) {
    const redactedSet = redactFields(set, redactors);
    if (redactedSet !== set) next = { ...next, $set: redactedSet };
  }
  const push = update.$push;
  if (isFields(push) && arrayPaths.length > 0) {
    const arrayRedactors = Object.fromEntries(arrayPaths.map(path => [path, redactors[path]]));
    const redactedPush = redactPushFields(push, arrayRedactors);
    if (redactedPush !== push) next = { ...next, $push: redactedPush };
  }
  return next;
}

const asArray =
  (redact: (items: unknown[]) => unknown[]): Redactor =>
  value =>
    Array.isArray(value) ? redact(value) : value;

function questRedactors(registry: ToolOutputRetentionRegistry): Redactors {
  const redactCalls = (calls: unknown[]) => redactTurnScopedFunctionCalls(calls as Fields[], registry);
  return {
    promptMeta: value => {
      if (!isFields(value) || !Array.isArray(value.functionCalls)) return value;
      const functionCalls = redactCalls(value.functionCalls);
      return functionCalls === value.functionCalls ? value : { ...value, functionCalls };
    },
    'promptMeta.functionCalls': asArray(redactCalls),
  };
}

function agentExecutionRedactors(registry: ToolOutputRetentionRegistry): Redactors {
  const redactState: Redactor = value => redactTurnScopedAgentState(value, registry);
  return {
    checkpoint: redactState,
    result: redactState,
    'checkpoint.steps': asArray(items => redactTurnScopedAgentSteps(items as Fields[], registry)),
    'checkpoint.messages': asArray(items => redactTurnScopedMessages(items, new Map(), registry)),
  };
}

function applyRetention(
  schema: mongoose.Schema,
  registry: ToolOutputRetentionRegistry,
  redactors: Redactors,
  arrayPaths: readonly string[]
): void {
  // The registry is fixed at module load, so a deployment with no turn-scoped tool pays nothing.
  if (!Object.values(registry).includes('turn')) return;

  schema.pre(['updateOne', 'updateMany', 'findOneAndUpdate'], function () {
    const update = this.getUpdate();
    if (!isFields(update)) return;
    const redacted = redactUpdate(update, redactors, arrayPaths);
    if (redacted !== update) this.setUpdate(redacted);
  });

  schema.pre('save', function () {
    for (const [path, redact] of Object.entries(redactors)) {
      if (path.includes('.')) continue;
      const value: unknown = this.get(path);
      if (value === undefined || value === null) continue;
      const plain = value instanceof mongoose.Document ? value.toObject() : value;
      const redacted = redact(plain);
      if (redacted !== plain) this.set(path, redacted);
    }
  });
}

export function applyQuestToolRetention(
  schema: mongoose.Schema,
  registry: ToolOutputRetentionRegistry = TOOL_OUTPUT_RETENTION
): void {
  applyRetention(schema, registry, questRedactors(registry), ['promptMeta.functionCalls']);
}

export function applyAgentExecutionToolRetention(
  schema: mongoose.Schema,
  registry: ToolOutputRetentionRegistry = TOOL_OUTPUT_RETENTION
): void {
  applyRetention(schema, registry, agentExecutionRedactors(registry), ['checkpoint.steps', 'checkpoint.messages']);
}
