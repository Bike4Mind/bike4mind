import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  CLIENT_REQUEST_MAX_PAYLOAD_BYTES,
  clientRequestMethods,
  isClientRequestMethod,
  payloadBytes,
} from './clientRequests';
import { HOST_ISSUED_ID_PREFIX, isHostIssuedId } from './envelope';
import { hostMethods } from './methods';
import { HOST_PROTOCOL_VERSION, KNOWN_HOST_CAPABILITIES } from './version';

// host/initialize's params exactly as hosts up to 1.5 parse them; kept frozen here, not derived.
const hostInitializeParamsBefore16 = z.object({
  clientId: z.string(),
  clientName: z.string(),
  clientVersion: z.string(),
  protocol: z.object({ major: z.number().int().nonnegative(), minor: z.number().int().nonnegative() }),
});

const initializeFrom16 = {
  clientId: 'c1',
  clientName: 'Desktop',
  clientVersion: '2.0.0',
  protocol: { major: 1, minor: 6 },
  clientCapabilities: ['screenCapture'],
};

describe('client requests in the protocol', () => {
  it('is protocol 1.6, with the clientRequests host capability', () => {
    expect(HOST_PROTOCOL_VERSION).toEqual({ major: 1, minor: 6 });
    expect(KNOWN_HOST_CAPABILITIES).toContain('clientRequests');
  });

  it("lets a host before 1.6 take a 1.6 client's host/initialize, dropping the field it does not know", () => {
    const parsed = hostInitializeParamsBefore16.safeParse(initializeFrom16);
    expect(parsed.success).toBe(true);
    expect(parsed.data).not.toHaveProperty('clientCapabilities');
  });

  it('keeps clientCapabilities optional, so a client before 1.6 still initializes', () => {
    const { clientCapabilities: _dropped, ...before16 } = initializeFrom16;
    expect(hostMethods['host/initialize'].params.safeParse(before16).success).toBe(true);
    expect(hostMethods['host/initialize'].params.parse(initializeFrom16).clientCapabilities).toEqual(['screenCapture']);
  });

  it('refuses an unknown key in every client request, params and results alike', () => {
    const samples: Record<keyof typeof clientRequestMethods, { params: unknown; result: unknown }> = {
      'client/browser.invoke': { params: { sessionId: 's1', action: 'click', args: {} }, result: { result: 1 } },
      'client/browser.closeSession': { params: { sessionId: 's1' }, result: {} },
      'client/screen.capture': { params: {}, result: { mediaType: 'image/png', base64: 'AA==' } },
      'client/model.capture': {
        params: { sessionId: 's1', request: {} },
        result: { mediaType: 'image/png', base64: 'AA==' },
      },
    };
    for (const [method, sample] of Object.entries(samples)) {
      if (!isClientRequestMethod(method)) throw new Error(method);
      const { params, result } = clientRequestMethods[method];
      expect(params.safeParse(sample.params).success, method).toBe(true);
      expect(result.safeParse(sample.result).success, method).toBe(true);
      expect(params.safeParse({ ...(sample.params as object), extra: 1 }).success, method).toBe(false);
      expect(result.safeParse({ ...(sample.result as object), extra: 1 }).success, method).toBe(false);
    }
  });

  it('marks host-issued ids so they never read as a client id', () => {
    expect(isHostIssuedId(`${HOST_ISSUED_ID_PREFIX}1`)).toBe(true);
    expect(isHostIssuedId(1)).toBe(false);
    expect(isHostIssuedId('1')).toBe(false);
    expect(isHostIssuedId(null)).toBe(false);
  });

  it('measures payloads as UTF-8 JSON bytes against an 8 MiB cap', () => {
    expect(CLIENT_REQUEST_MAX_PAYLOAD_BYTES).toBe(8 * 1024 * 1024);
    // Nine characters, one of them two bytes in UTF-8.
    expect(payloadBytes({ a: '\u00e9' })).toBe(10);
    expect(payloadBytes(undefined)).toBe(0);
  });
});
