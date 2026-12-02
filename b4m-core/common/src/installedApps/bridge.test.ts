import { describe, expect, it } from 'vitest';
import { AppIdSchema } from './appId';
import {
  APP_BRIDGE_METHODS,
  APP_BRIDGE_SUPPORTED_API_VERSIONS,
  AppBridgeEventSchema,
  AppBridgeRequestSchema,
  AppBridgeResponseSchema,
  appBridgeFailure,
  appBridgeMethodsFor,
  appBridgeSuccess,
  negotiateAppBridgeApiVersion,
  type AppBridgeRequestOf,
} from './bridge';
import { APP_BRIDGE_API_VERSION } from './manifest';

const viaWire = (value: unknown): unknown => JSON.parse(JSON.stringify(value));

const handshake: AppBridgeRequestOf<'bridge.handshake'> = {
  apiVersion: 1,
  id: 'req-1',
  method: 'bridge.handshake',
  params: { apiVersions: [1] },
};

const appInfo: AppBridgeRequestOf<'app.info'> = { apiVersion: 1, id: 'req-2', method: 'app.info', params: {} };

describe('AppBridgeRequestSchema', () => {
  it('round-trips every request through the wire', () => {
    for (const request of [handshake, appInfo]) {
      expect(AppBridgeRequestSchema.parse(viaWire(request))).toEqual(request);
    }
  });

  it.each([
    ['an unknown method', { ...appInfo, method: 'fs.read' }],
    ['params for a method that takes none', { ...appInfo, params: { path: '/etc' } }],
    ['handshake without versions', { ...handshake, params: { apiVersions: [] } }],
    ['an empty id', { ...appInfo, id: '' }],
    ['a missing apiVersion', { id: 'x', method: 'app.info', params: {} }],
  ])('rejects %s', (_label, value) => {
    expect(AppBridgeRequestSchema.safeParse(value).success).toBe(false);
  });
});

describe('responses', () => {
  it('echoes the request id, version and method on success, and round-trips', () => {
    const response = appBridgeSuccess(appInfo, {
      appId: AppIdSchema.parse('pomodoro'),
      name: 'Pomodoro',
      artifactId: '664f1c2b9a1e4d0012ab34cd',
      artifactVersion: 3,
      capabilities: [],
    });
    expect(response).toMatchObject({ apiVersion: 1, id: 'req-2', ok: true, method: 'app.info' });
    expect(AppBridgeResponseSchema.parse(viaWire(response))).toEqual(response);
  });

  it('refuses to build a success whose result does not match the method', () => {
    expect(() => appBridgeSuccess(handshake, { apiVersion: 0, methods: [] } as never)).toThrow();
  });

  it('builds a typed failure that round-trips', () => {
    const failure = appBridgeFailure(appInfo, 'capability_not_granted', 'Not granted');
    expect(failure).toEqual({
      apiVersion: 1,
      id: 'req-2',
      ok: false,
      error: { code: 'capability_not_granted', message: 'Not granted' },
    });
    expect(AppBridgeResponseSchema.parse(viaWire(failure))).toEqual(failure);
  });

  it('rejects an unknown error code and a success without a result', () => {
    expect(
      AppBridgeResponseSchema.safeParse({
        ...appBridgeFailure(appInfo, 'internal', 'x'),
        error: { code: 'nope', message: 'x' },
      }).success
    ).toBe(false);
    expect(AppBridgeResponseSchema.safeParse({ apiVersion: 1, id: 'a', ok: true, method: 'app.info' }).success).toBe(
      false
    );
  });
});

describe('events', () => {
  it('round-trips a grants change', () => {
    const event = { apiVersion: 1, event: 'app.grantsChanged', data: { capabilities: [{ kind: 'tray' }] } };
    expect(AppBridgeEventSchema.parse(viaWire(event))).toEqual(event);
    expect(AppBridgeEventSchema.safeParse({ ...event, event: 'app.unknown' }).success).toBe(false);
  });
});

describe('negotiateAppBridgeApiVersion', () => {
  it('picks the highest shared version', () => {
    expect(negotiateAppBridgeApiVersion([1, 2, 3], [2, 1])).toBe(2);
  });

  it('returns null when nothing is shared', () => {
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
