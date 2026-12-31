import { describe, expect, it } from 'vitest';
import { startRefusal } from './refusal';
import { parseRetryAfter, rateLimitMessage, unexpectedStatus } from './rateLimit';
import { ALL_TOOLS } from './register';
import { connectClient, json, makeCtx, mockTransport, resultText } from './testUtils';
import { httpFailure } from './toolsets/http';
import { searchFailure } from './toolsets/notebooks/searchNotebooks';
import type { TransportResponse } from './transport/types';

const PER_MINUTE = 'Rate limited. Wait a minute, then try again.';
const refused = (json: unknown, retryAfter?: string): TransportResponse => ({
  status: 429,
  headers: retryAfter === undefined ? {} : { 'retry-after': retryAfter },
  json,
});
const daily = { error: 'Rate limit exceeded.', errorCode: 'api_key_daily_limit_exceeded' };

describe('rateLimitMessage', () => {
  it.each([
    ['a per-minute refusal', { error: 'Rate limit exceeded.', errorCode: 'api_key_rate_limit_exceeded' }],
    ['a refusal with no code', { error: 'Too many requests' }],
    ['an empty body', undefined],
  ])('says to wait a minute for %s', (_name, body) => {
    expect(rateLimitMessage(refused(body, '30'))).toBe(PER_MINUTE);
  });

  it.each([
    ['59', 'a minute'],
    ['60', 'a minute'],
    ['61', 'about 2 minutes'],
    ['3600', 'about 60 minutes'],
    ['7200', 'about 2 hours'],
  ])('names the wait of any other limit for Retry-After %s', (retryAfter, wait) => {
    expect(rateLimitMessage(refused({ error: 'Too many requests' }, retryAfter))).toBe(
      `Rate limited. Wait ${wait}, then try again.`
    );
  });

  it.each([
    ['1', 'about 1 minute;'],
    ['61', 'about 2 minutes;'],
    ['5340', 'about 89 minutes;'],
    ['5341', 'about 2 hours;'],
    ['18001', 'about 6 hours;'],
    [undefined, 'up to a day;'],
    ['soon', 'up to a day;'],
    ['-1', 'up to a day;'],
    ['1.5', 'up to a day;'],
    ['9'.repeat(310), 'up to a day;'],
  ])('names the daily limit and its reset for Retry-After %s', (retryAfter, reset) => {
    expect(rateLimitMessage(refused(daily, retryAfter))).toBe(
      `This key has reached its daily request limit. It resets in ${reset} retrying sooner will not help.`
    );
  });

  it('passes on the server message when it carries upgradeUrl', () => {
    const error = 'Daily limit reached: subscribe at https://app.example.com/plans. This limit resets in 7200 seconds.';
    const body = { ...daily, error, upgradeUrl: 'https://app.example.com/plans' };
    expect(rateLimitMessage(refused(body, '7200'))).toBe(error);
    expect(rateLimitMessage(refused({ ...body, error: 'Subscribe to lift this limit!' }))).toBe(
      'Subscribe to lift this limit!'
    );
  });

  it.each([null, '', '   ', 'not a URL', '/billing/plans', 5])('ignores an upgradeUrl of %j', upgradeUrl => {
    expect(rateLimitMessage(refused({ ...daily, upgradeUrl }, '7200'))).toMatch(/^This key has reached its daily/);
  });

  it('falls back to its own daily text when upgradeUrl comes without a message', () => {
    const body = { errorCode: daily.errorCode, upgradeUrl: 'https://app.example.com/plans' };
    expect(rateLimitMessage(refused(body, '7200'))).toMatch(/daily request limit\. It resets in about 2 hours;/);
  });

  it('keeps the server reason for a used-up daily allowance and adds the reset', () => {
    const body = { error: 'Daily limit reached. Try again tomorrow.', errorCode: 'daily_free_limit_reached' };
    expect(rateLimitMessage(refused(body, '7200'))).toBe(
      'Daily limit reached. Try again tomorrow. It resets in about 2 hours; retrying sooner will not help.'
    );
    expect(rateLimitMessage(refused({ errorCode: body.errorCode }))).toMatch(/^The daily free allowance is used up\. /);
  });
});

describe('parseRetryAfter', () => {
  it('reads seconds or an HTTP date, and answers null otherwise', () => {
    expect(parseRetryAfter({ 'retry-after': '12' })).toBe(12);
    expect(parseRetryAfter({ 'retry-after': new Date(30_000).toUTCString() }, 0)).toBe(30);
    expect(parseRetryAfter({ 'retry-after': '0' })).toBe(1);
    expect(parseRetryAfter({ 'retry-after': new Date(30_000).toUTCString() }, 60_000)).toBe(1);
    expect(parseRetryAfter({})).toBeNull();
    expect(parseRetryAfter({ 'retry-after': 'soon' })).toBeNull();
  });

  it.each(['Thu, 01 Jan 1970 00:00:30 GMT', 'Thursday, 01-Jan-70 00:00:30 GMT', 'Thu Jan  1 00:00:30 1970'])(
    'rounds up seconds for the HTTP-date %s',
    date => {
      expect(parseRetryAfter({ 'retry-after': date }, 900)).toBe(30);
    }
  );

  it.each(['', '-1', '+1', '1.5', '2027-01-01T00:00:00Z', '9007199254740993'])(
    'ignores malformed delays %j',
    header => {
      expect(parseRetryAfter({ 'retry-after': header }, 0)).toBeNull();
    }
  );
});

describe('callers of rateLimitMessage', () => {
  const res = refused(daily, '18000');
  const expected = rateLimitMessage(res);

  it('share its text', () => {
    expect(resultText(startRefusal(res, makeCtx(), 'start the run'))).toBe(expected);
    expect(httpFailure(res, 'Listing files', 'files:read')).toBe(expected);
    expect(searchFailure(res, 'omit query to list recent notebooks')).toBe(expected);
  });

  it.each([
    ['search_notebooks', { query: 'trip' }],
    ['search', { query: 'trip' }],
    ['update_skill', { skill_id: '0123456789abcdef01234567', skill_md: '---\nname: a\ndescription: b\n---\nBody' }],
  ])('%s reports the daily limit over MCP', async (name, args) => {
    const client = await connectClient(makeCtx({ transport: mockTransport(async () => res) }));
    const result = await client.callTool({ name, arguments: args });
    expect(result.isError).toBe(true);
    expect(resultText(result)).toBe(expected);
  });

  const id = '0123456789abcdef01234567';
  const uuid = '01234567-89ab-4def-8123-456789abcdef';
  const cases: [string, Record<string, unknown>][] = [
    ['search_notebooks', {}],
    ['read_notebook', { notebook_id: id }],
    ['list_artifacts', {}],
    ['get_artifact', { artifact_id: 'a1' }],
    ['list_lakes', {}],
    ['list_skills', {}],
    ['get_skill', { skill_id: id }],
    ['submit_skill_version', { skill_id: id }],
    ['list_public_models', {}],
    ['whats_new', {}],
    ['fetch', { id: `notebook:${id}` }],
    ['fetch', { id: 'artifact:a1' }],
    ['list_live_artifacts', {}],
    ['whoami', {}],
    ['search', { query: 'trip' }],
    ['get_usage', {}],
    ['get_live_artifact', { page: 'p1' }],
    ['list_live_artifact_comments', {}],
    ['get_notebook', { notebook_id: id }],
    ['list_files', {}],
    ['get_file', { file_id: id }],
    ['read_file', { file_id: id }],
    ['list_projects', {}],
    ['get_project', { project_id: id }],
    ['list_agents', {}],
    ['list_functions', {}],
    ['get_function', { function_id: id }],
    ['list_my_functions', {}],
    ['get_function_source', { function_id: id }],
    ['get_function_share', { function_id: id }],
    ['find_function_recipient', { function_id: id, email: 'a@example.com' }],
    ['list_research_configs', { lake_id: id }],
    ['get_research_run', { lake_id: id, run_id: id }],
    ['list_research_runs', { lake_id: id }],
    ['list_research_proposals', { lake_id: id }],
    ['get_lake_config_history', { lake_id: id }],
    ['get_bob_report', { run_id: uuid }],
    ['get_bob_comparison', { comparison_id: uuid }],
    ['list_bob_reports', {}],
    ['bob_runs_left', {}],
  ];
  it.each(cases)('%s %j says when the daily limit resets', async (name, args) => {
    const client = await connectClient(makeCtx({ transport: mockTransport(async () => res) }));
    const text = JSON.stringify(await client.callTool({ name, arguments: args }));
    expect(text).toContain(expected);
    expect(text).not.toMatch(/again shortly/);
  });

  it('covers every read-only tool, so a new one has to be added above', () => {
    const exempt = [
      'about_bike4mind', // makes no request
      'search_lakes', // names the wait in its own words
      'wait_for_job', // keeps polling through a 429
    ];
    const readOnly = ALL_TOOLS.filter(t => t.annotations.readOnlyHint).map(t => t.name);
    const covered = new Set([...cases.map(([name]) => name), ...exempt]);
    expect(readOnly.filter(name => !covered.has(name))).toEqual([]);
  });

  it.each(['getSessionById', 'listSessionQuests'])(
    'the notebook resource says when the daily limit resets if %s is refused',
    async refusedOperation => {
      const transport = mockTransport(async op => (op === refusedOperation ? res : json(200, { name: 'Notes' })));
      const client = await connectClient(makeCtx({ transport }));
      await expect(client.readResource({ uri: `b4m://notebook/${id}` })).rejects.toThrow(expected);
      expect(transport.call).toHaveBeenCalledTimes(refusedOperation === 'getSessionById' ? 1 : 2);
    }
  );

  it.each([
    ['fails', 403, true],
    ['adds a note', 200, false],
  ])(
    'search %s with the reset when only artifacts are limited and notebooks answer %i',
    async (_name, status, failed) => {
      const transport = mockTransport(async op => (op === 'searchArtifacts' ? res : json(status, {})));
      const client = await connectClient(makeCtx({ transport }));
      const result = await client.callTool({ name: 'search', arguments: { query: 'trip' } });
      expect(Boolean(result.isError)).toBe(failed);
      expect(JSON.stringify(result.content)).toContain(expected);
    }
  );

  it('leaves other statuses to a short retry', () => {
    expect(unexpectedStatus({ ...res, status: 502 }, 'Listing lakes')).toBe(
      'Listing lakes failed with HTTP 502. Try again shortly.'
    );
  });
});
