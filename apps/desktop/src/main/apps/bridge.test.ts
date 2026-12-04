import { AppBridgeResponseSchema, type AppId } from '@bike4mind/common';
import { describe, expect, it } from 'vitest';
import { AppBridgeCallerRejected, handleAppBridgeRequest, type AppBridgeAppInfo } from './bridge';
import { appId, OBJECT_ID } from './__tests__/support';

const APP_ONE = appId('app-one');
const APP_TWO = appId('app-two');

function info(id: AppId): AppBridgeAppInfo {
  return { appId: id, name: `App ${id}`, artifactId: OBJECT_ID, artifactVersion: 2, grantedCapabilities: [] };
}

const context = { appInfo: (id: AppId) => (id === APP_ONE || id === APP_TWO ? info(id) : null) };

function call(caller: AppId | null, message: unknown) {
  const response = handleAppBridgeRequest(caller, message, context);
  // Every reply the host sends must itself satisfy the contract.
  expect(AppBridgeResponseSchema.safeParse(response).success).toBe(true);
  return response;
}

describe('handleAppBridgeRequest', () => {
  it('negotiates the highest shared version and offers only the methods the grants allow', () => {
    expect(
      call(APP_ONE, { apiVersion: 1, id: 'h1', method: 'bridge.handshake', params: { apiVersions: [1, 7] } })
    ).toEqual({
      apiVersion: 1,
      id: 'h1',
      ok: true,
      method: 'bridge.handshake',
      result: { apiVersion: 1, methods: ['bridge.handshake', 'app.info'] },
    });
  });

  it('answers a handshake with no shared version with unsupported_api_version', () => {
    const response = call(APP_ONE, {
      apiVersion: 2,
      id: 'h2',
      method: 'bridge.handshake',
      params: { apiVersions: [2, 3] },
    });
    expect(response).toMatchObject({ ok: false, error: { code: 'unsupported_api_version' } });
  });

  it('answers app.info for the caller resolved from the sender, never an id the page sends', () => {
    const claimed = call(APP_ONE, { apiVersion: 1, id: 'i1', method: 'app.info', params: {}, appId: 'app-two' });
    expect(claimed).toMatchObject({ ok: true, result: { appId: 'app-one', name: 'App app-one' } });
    expect(call(APP_TWO, { apiVersion: 1, id: 'i3', method: 'app.info', params: {} })).toMatchObject({
      ok: true,
      result: { appId: 'app-two' },
    });
  });

  it('rejects an envelope on a version this host does not speak', () => {
    expect(call(APP_ONE, { apiVersion: 5, id: 'v', method: 'app.info', params: {} })).toMatchObject({
      ok: false,
      error: { code: 'unsupported_api_version' },
    });
  });

  it('separates an unknown method from a malformed request', () => {
    expect(call(APP_ONE, { apiVersion: 1, id: 'u', method: 'files.read', params: {} })).toMatchObject({
      id: 'u',
      ok: false,
      error: { code: 'unknown_method' },
    });
    expect(call(APP_ONE, 'not an envelope')).toMatchObject({
      id: 'invalid',
      ok: false,
      error: { code: 'invalid_request' },
    });
    expect(call(APP_ONE, { apiVersion: 1, id: 'p', method: 'app.info', params: { extra: true } })).toMatchObject({
      ok: false,
      error: { code: 'invalid_request' },
    });
  });

  it('throws, with no reply body, for a call no app window made', () => {
    expect(() =>
      handleAppBridgeRequest(null, { apiVersion: 1, id: 'x', method: 'app.info', params: {} }, context)
    ).toThrow(AppBridgeCallerRejected);
  });

  it('answers internal for an app that is not running', () => {
    expect(call(appId('app-gone'), { apiVersion: 1, id: 'g', method: 'app.info', params: {} })).toMatchObject({
      ok: false,
      error: { code: 'internal' },
    });
  });
});
