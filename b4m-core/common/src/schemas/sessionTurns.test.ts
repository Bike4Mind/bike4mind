import { describe, expect, it } from 'vitest';
import { CLIENT_UNLIMITED_HISTORY_VALUE, LLMApiRequestBodySchema } from '../llm';
import { SessionTurnComposerOptionsSchema, SessionTurnRequestSchema } from './sessionTurns';

describe('SessionTurnComposerOptionsSchema', () => {
  it('accepts an empty object without defaulting messageFileIds', () => {
    expect(SessionTurnComposerOptionsSchema.parse({})).toEqual({});
  });

  it('accepts the web unlimited history mark that the public history_count refuses', () => {
    expect(SessionTurnComposerOptionsSchema.safeParse({ historyCount: CLIENT_UNLIMITED_HISTORY_VALUE }).success).toBe(
      true
    );
    expect(
      SessionTurnRequestSchema.safeParse({
        session_id: 's',
        message: 'm',
        model: 'claude-opus-4-8',
        history_count: CLIENT_UNLIMITED_HISTORY_VALUE,
      }).success
    ).toBe(false);
  });

  it('carries params without a model so the request model stays authoritative', () => {
    const parsed = SessionTurnComposerOptionsSchema.parse({ params: { temperature: 0.2, model: 'other-model' } });
    expect(parsed.params).toEqual({ temperature: 0.2 });
  });

  it('takes whole-workbench file id lists that the public lists cap at 100', () => {
    const ids = Array.from({ length: 150 }, (_, index) => `f-${index}`);
    expect(SessionTurnComposerOptionsSchema.safeParse({ fabFileIds: ids, messageFileIds: ids }).success).toBe(true);
    expect(
      SessionTurnRequestSchema.safeParse({ session_id: 's', message: 'm', model: 'claude-opus-4-8', fab_file_ids: ids })
        .success
    ).toBe(false);
  });

  it('rejects a wrongly typed field', () => {
    expect(SessionTurnComposerOptionsSchema.safeParse({ enableMementos: 'yes' }).success).toBe(false);
  });

  it('is not part of the public request schema', () => {
    const parsed = SessionTurnRequestSchema.parse({
      session_id: 's',
      message: 'm',
      model: 'claude-opus-4-8',
      composer: { enableMementos: true },
    });
    expect(parsed).not.toHaveProperty('composer');
  });

  // The composer allowlist is hand-picked and zod strips unknown keys, so a field added to the web
  // payload would be dropped silently. Every web-only field must be either allowed or listed here.
  it('accounts for every web request field, either allowed or deliberately excluded', () => {
    const excluded = new Set([
      'message',
      'sessionId',
      'systemPrompt',
      'deniedTools',
      'disableUserIntegrations',
      'organizationId',
      'agentIds',
      'retentionMode',
      'sessionName',
      'clientSubmittedAt',
      'promptMode',
      // Accepted by the web schema but never set by the web composer.
      'skipReplyChoices',
      'toolPromptId',
      'fallbackModel',
      'embeddingModel',
      'allowedAgents',
      'enableSlackTools',
    ]);
    const allowed = new Set(Object.keys(SessionTurnComposerOptionsSchema.shape));
    const unaccounted = Object.keys(LLMApiRequestBodySchema.shape).filter(
      key => !allowed.has(key) && !excluded.has(key)
    );
    expect(unaccounted).toEqual([]);
    expect([...excluded].filter(key => allowed.has(key))).toEqual([]);
  });
});
