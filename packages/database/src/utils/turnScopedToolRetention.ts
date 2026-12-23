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
 * model layer, so a quest or agent-run writer is covered without having to remember to redact.
 *
 * Covered: update, updateOne, updateMany, findOneAndUpdate (and findByIdAndUpdate), replaceOne and
 * findOneAndReplace, through top-level fields, `$set`, `$setOnInsert`, `$push` and `$addToSet`; and
 * document save/create. An update leaves the caller's object raw; a save redacts the document it
 * saves. Not covered, so never use them to write tool output: positional paths into an element
 * (`promptMeta.functionCalls.3.returnValue`, `.$.`, arrayFilters), aggregation-pipeline updates,
 * `bulkWrite`/`insertMany`, and raw `Model.collection` calls.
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

/** A `$push`/`$addToSet` value: one element, or `{ $each: [...] }`. An element is redacted as a one-item array. */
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
 * implicit `$set` or a replacement document), under `$set`/`$setOnInsert`, or under
 * `$push`/`$addToSet` (array paths). Returns the input when nothing changes.
 */
export function redactUpdate(update: Fields, redactors: Redactors, arrayPaths: readonly string[] = []): Fields {
  let next = redactFields(update, redactors);
  for (const operator of ['$set', '$setOnInsert']) {
    const fields = update[operator];
    if (!isFields(fields)) continue;
    const redacted = redactFields(fields, redactors);
    if (redacted !== fields) next = { ...next, [operator]: redacted };
  }
  if (arrayPaths.length === 0) return next;
  const arrayRedactors = Object.fromEntries(arrayPaths.map(path => [path, redactors[path]]));
  for (const operator of ['$push', '$addToSet']) {
    const fields = update[operator];
    if (!isFields(fields)) continue;
    const redacted = redactPushFields(fields, arrayRedactors);
    if (redacted !== fields) next = { ...next, [operator]: redacted };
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

  schema.pre(['updateOne', 'updateMany', 'findOneAndUpdate', 'replaceOne', 'findOneAndReplace'], function () {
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
