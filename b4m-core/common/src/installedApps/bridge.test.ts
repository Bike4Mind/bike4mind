import { describe, expect, it } from 'vitest';
import { AppIdSchema } from './appId';
import {
  APP_BRIDGE_METHODS,
  APP_BRIDGE_SUPPORTED_API_VERSIONS,
  AppBridgeErrorResponseSchema,
  AppBridgeEventSchema,
  AppBridgeProgressSchema,
  AppBridgeRequestSchema,
  AppBridgeResponseSchema,
  AppBridgeSuccessResponseSchema,
  appBridgeFailure,
  appBridgeMethodsFor,
  appBridgeSuccess,
  negotiateAppBridgeApiVersion,
  type AppBridgeRequestOf,
} from './bridge';
import { APP_BRIDGE_API_VERSION } from './manifest';

const issuePaths = (result: { error?: { issues: { path: PropertyKey[] }[] } }) =>
  result.error?.issues.map(issue => issue.path.join('.')) ?? [];
const viaWire = (value: unknown): unknown => JSON.parse(JSON.stringify(value));

const handshake: AppBridgeRequestOf<'bridge.handshake'> = {
  apiVersion: 1,
  id: 'req-1',
  method: 'bridge.handshake',
  params: { apiVersions: [1] },
};

const appInfo: AppBridgeRequestOf<'app.info'> = { apiVersion: 1, id: 'req-2', method: 'app.info', params: {} };

const appInfoResult = {
  appId: AppIdSchema.parse('pomodoro'),
  name: 'Pomodoro',
  artifactId: '664f1c2b9a1e4d0012ab34cd',
  artifactVersion: 3,
  grantedCapabilities: [{ kind: 'tray' as const }],
};

describe('AppBridgeRequestSchema', () => {
  it('round-trips every request through the wire', () => {
    for (const request of [handshake, appInfo]) {
      expect(AppBridgeRequestSchema.parse(viaWire(request))).toEqual(request);
    }
  });

  it.each([
    ['an unknown method', { ...appInfo, method: 'fs.read' }, 'method'],
    ['params for a method that takes none', { ...appInfo, params: { path: '/etc' } }, 'params'],
    ['handshake without versions', { ...handshake, params: { apiVersions: [] } }, 'params.apiVersions'],
    ['an empty id', { ...appInfo, id: '' }, 'id'],
    ['a missing apiVersion', { id: 'x', method: 'app.info', params: {} }, 'apiVersion'],
  ])('rejects %s at its field', (_label, value, path) => {
    expect(issuePaths(AppBridgeRequestSchema.safeParse(value))).toEqual([path]);
  });
});

describe('responses', () => {
  it('echoes the request id, version and method on success, and round-trips', () => {
    const response = appBridgeSuccess(appInfo, appInfoResult);
    expect(response).toMatchObject({ apiVersion: 1, id: 'req-2', ok: true, method: 'app.info' });
    expect(AppBridgeResponseSchema.parse(viaWire(response))).toEqual(response);
  });

  it('rejects a success whose result does not fit its method', () => {
    const mismatched = { apiVersion: 1, id: 'req-1', ok: true, method: 'bridge.handshake', result: appInfoResult };
    expect(issuePaths(AppBridgeSuccessResponseSchema.safeParse(mismatched))).toEqual([
      'result.apiVersion',
      'result.methods',
    ]);
  });

  it('types app.info strictly: artifact id, version and a granted capability set', () => {
    const parse = (result: object) =>
      AppBridgeSuccessResponseSchema.safeParse({ ...appBridgeSuccess(appInfo, appInfoResult), result });
    expect(issuePaths(parse({ ...appInfoResult, artifactId: '   ' }))).toEqual(['result.artifactId']);
    expect(issuePaths(parse({ ...appInfoResult, artifactVersion: 0 }))).toEqual(['result.artifactVersion']);
    expect(issuePaths(parse({ ...appInfoResult, grantedCapabilities: [{ kind: 'run_programs' }] }))).toEqual([
      'result.grantedCapabilities.0.scope',
    ]);
  });

  it('builds a typed failure, including a user decline, that round-trips', () => {
    const failure = appBridgeFailure(appInfo, 'user_declined', 'The user said no');
    expect(failure).toEqual({
      apiVersion: 1,
      id: 'req-2',
      ok: false,
      error: { code: 'user_declined', message: 'The user said no' },
    });
    expect(AppBridgeResponseSchema.parse(viaWire(failure))).toEqual(failure);
  });

  it('rejects an unknown error code and a success without a result at their fields', () => {
    const unknownCode = { ...appBridgeFailure(appInfo, 'internal', 'x'), error: { code: 'nope', message: 'x' } };
    expect(issuePaths(AppBridgeErrorResponseSchema.safeParse(unknownCode))).toEqual(['error.code']);
    const noResult = { apiVersion: 1, id: 'a', ok: true, method: 'app.info' };
    expect(issuePaths(AppBridgeSuccessResponseSchema.safeParse(noResult))).toEqual(['result']);
    // Through the combined schema neither parses, so a client can never mistake them for a reply.
    expect(AppBridgeResponseSchema.safeParse(unknownCode).success).toBe(false);
    expect(AppBridgeResponseSchema.safeParse(noResult).success).toBe(false);
  });
});

describe('progress and events', () => {
  it('reserves a progress envelope keyed to the request id', () => {
    const progress = { apiVersion: 1, id: 'req-3', progress: { seq: 0, data: { done: 1, total: 4 } } };
    expect(AppBridgeProgressSchema.parse(viaWire(progress))).toEqual(progress);
    expect(issuePaths(AppBridgeProgressSchema.safeParse({ ...progress, progress: { seq: -1, data: null } }))).toEqual([
      'progress.seq',
    ]);
  });

  it('round-trips a grants change and rejects an unknown event', () => {
    const event = { apiVersion: 1, event: 'app.grantsChanged', data: { grantedCapabilities: [{ kind: 'tray' }] } };
    expect(AppBridgeEventSchema.parse(viaWire(event))).toEqual(event);
    expect(issuePaths(AppBridgeEventSchema.safeParse({ ...event, event: 'app.unknown' }))).toEqual(['event']);
  });
});

describe('negotiateAppBridgeApiVersion', () => {
  it('picks the highest shared version, or null when none is shared', () => {
    expect(negotiateAppBridgeApiVersion([1, 2, 3], [2, 1])).toBe(2);
    expect(negotiateAppBridgeApiVersion([2], [1])).toBeNull();
  });

  it('accepts the current version from this build', () => {
    expect(negotiateAppBridgeApiVersion(APP_BRIDGE_SUPPORTED_API_VERSIONS, [APP_BRIDGE_API_VERSION])).toBe(
      APP_BRIDGE_API_VERSION
    );
  });
});

describe('method registry', () => {
  it('lists exactly the methods the request union accepts', () => {
    const unionMethods = AppBridgeRequestSchema.options.map(option => option.shape.method.value).sort();
    expect(Object.keys(APP_BRIDGE_METHODS).sort()).toEqual(unionMethods);
  });

  it('offers capability-free methods to an app with no grants', () => {
    expect(appBridgeMethodsFor(new Set()).sort()).toEqual(['app.info', 'bridge.handshake']);
  });
});
