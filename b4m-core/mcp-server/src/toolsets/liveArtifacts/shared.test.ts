import { describe, expect, it } from 'vitest';
import { confirmationResult, describeFailure, resolvePublicId, StepError } from './shared';
import { fakeDeployment, USER_ID } from './__tests__/fakeDeployment';

const res = (status: number, json?: unknown, headers: Record<string, string> = {}) => ({ status, headers, json });

describe('confirmationResult', () => {
  it('maps a 202 to a confirmation job and ignores other statuses', () => {
    const out = confirmationResult(
      res(202, { confirmation_id: 'abc', confirm_url: 'https://app.example.com/c', expires_at: 'x' })
    );
    expect(out?.structuredContent).toEqual({
      status: 'needs_confirmation',
      job: 'confirmation:abc',
      confirm_url: 'https://app.example.com/c',
    });
    expect(confirmationResult(res(200, {}))).toBeNull();
    expect(confirmationResult(res(202, {}))?.isError).toBe(true);
  });
});

describe('describeFailure', () => {
  it('lists each violation and the fix for a known code', () => {
    const text = describeFailure(
      res(422, {
        error: 'Invalid',
        errorCode: 'embed_requires_open_public',
        violations: [
          { type: 'a', message: 'first', file: 'index.html', line: 2 },
          { type: 'b', message: 'second' },
        ],
      }),
      'Publishing'
    );
    expect(text.split('\n')).toEqual([
      'Publishing was rejected (HTTP 422): Invalid',
      '- index.html:2: first',
      '- second',
      'Embed origins need visibility public and no access gate.',
    ]);
  });
  it('names the missing scope on a plain 403 and the wait on a 429', () => {
    expect(describeFailure(res(403, { error: 'Forbidden', required_scopes: ['artifacts:publish'] }), 'X')).toMatch(
      /needs: artifacts:publish/
    );
    expect(describeFailure(res(429, {}, { 'retry-after': '7' }), 'X')).toMatch(
      /^X was refused\. Rate limited\. Wait a minute/
    );
    expect(describeFailure(res(503), 'X')).toMatch(/HTTP 503/);
  });
});

describe('describeFailure codes and conflicts', () => {
  it('matches a fix whatever the case of the errorCode', () => {
    expect(
      describeFailure(res(422, { error: 'Invalid', errorCode: 'EMBED_REQUIRES_OPEN_PUBLIC' }), 'Finalizing')
    ).toMatch(/Embed origins need visibility public and no access gate/);
  });
  it('gives the retry hint only for a version mismatch, and passes other conflicts through', () => {
    const lastLink = describeFailure(
      res(409, { error: 'The last share link of a gated page cannot be revoked', errorCode: 'last_link_gated' }),
      'Revoking the share link'
    );
    expect(lastLink).toBe('Revoking the share link failed: The last share link of a gated page cannot be revoked');
    expect(describeFailure(res(409, { error: 'Not archived' }), 'Restoring')).not.toMatch(/retry|again/i);
    expect(describeFailure(res(409, { error: 'Changed', errorCode: 'base_version_mismatch' }), 'X')).toMatch(
      /Run the call again/
    );
  });
});

describe('resolvePublicId', () => {
  it('passes a public id through and looks a bundle URL up by tier, scope and slug', async () => {
    const dep = fakeDeployment();
    dep.overrides.listPublishedPages = () =>
      res(200, {
        data: [
          { public_id: 'other', tier: 'user', scope_id: USER_ID, slug: 'other' },
          { public_id: 'hit', tier: 'user', scope_id: USER_ID, slug: 'report' },
        ],
        next_cursor: null,
      });
    expect(await resolvePublicId(dep.ctx, 'abc123')).toBe('abc123');
    expect(await resolvePublicId(dep.ctx, `https://x.example/p/u/${USER_ID}/report`)).toBe('hit');
    await expect(resolvePublicId(dep.ctx, `/p/u/${USER_ID}/missing`)).rejects.toBeInstanceOf(StepError);
  });
});
