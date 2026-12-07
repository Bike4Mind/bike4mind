import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { clientRequestMethods } from '@shared/hostProtocol/clientRequests';
import { HOST_ERROR_CODES } from '@shared/hostProtocol/envelope';
import { hostMethods, hostNotifications } from '@shared/hostProtocol/methods';
import { hostMethodRequirements } from '@shared/hostProtocol/methodRequirements';
import {
  buildHostProtocolSchema,
  PHONE_HOST_METHODS,
  PHONE_HOST_NOTIFICATIONS,
  serializeHostProtocolSchema,
} from '@shared/hostProtocol/schemaExport';
import { HOST_PROTOCOL_VERSION, KNOWN_HOST_CAPABILITIES } from '@shared/hostProtocol/version';

type JsonObject = Record<string, unknown>;

const findUnconstrained = (node: unknown, path = ''): string[] => {
  if (Array.isArray(node)) return node.flatMap((item, index) => findUnconstrained(item, `${path}[${index}]`));
  if (typeof node !== 'object' || node === null) return [];
  const entries = Object.entries(node);
  return entries.flatMap(([key, value]) => {
    const here = `${path}.${key}`;
    const empty =
      typeof value === 'object' && value !== null && !Array.isArray(value) && Object.keys(value).length === 0;
    return empty && key !== 'properties' && key !== 'phoneSubset' ? [here] : findUnconstrained(value, here);
  });
};

// Values the protocol itself leaves free-form (z.unknown, z.record of unknown, an input-side transform).
const DELIBERATELY_UNCONSTRAINED = [
  '.methods.session/configure.params.properties.patch.properties.generation',
  '.clientRequests.client/browser.invoke.params.properties.args.additionalProperties',
  '.clientRequests.client/browser.invoke.result.properties.result',
  '.clientRequests.client/model.capture.params.properties.request.additionalProperties',
];

const checkedInPath = resolve(__dirname, '../../protocol/host-protocol.schema.json');

describe('host protocol schema export', () => {
  it('matches the checked-in file (regenerate with `pnpm --filter @bike4mind/desktop protocol:schema`)', () => {
    expect(readFileSync(checkedInPath, 'utf8') === serializeHostProtocolSchema()).toBe(true);
  });

  it('covers every method, notification, client request, capability and error code of the registry', () => {
    const schema = buildHostProtocolSchema() as Record<string, Record<string, unknown>>;
    expect(Object.keys(schema.methods).sort()).toEqual(Object.keys(hostMethods).sort());
    expect(Object.keys(schema.notifications).sort()).toEqual(Object.keys(hostNotifications).sort());
    expect(Object.keys(schema.clientRequests).sort()).toEqual(Object.keys(clientRequestMethods).sort());
    expect(schema.protocol).toEqual(HOST_PROTOCOL_VERSION);
    expect(schema.capabilities).toEqual([...KNOWN_HOST_CAPABILITIES]);
    expect(schema.errorCodes).toEqual(HOST_ERROR_CODES);
  });

  it('records the capability gate of every gated method and no other', () => {
    const methods = buildHostProtocolSchema().methods as Record<string, { requires?: unknown }>;
    for (const [name, entry] of Object.entries(methods)) {
      expect(entry.requires, name).toEqual((hostMethodRequirements as Record<string, unknown>)[name]);
    }
  });

  it('names only registry entries in the phone subset', () => {
    for (const name of PHONE_HOST_METHODS) expect(Object.hasOwn(hostMethods, name), name).toBe(true);
    for (const name of PHONE_HOST_NOTIFICATIONS) expect(Object.hasOwn(hostNotifications, name), name).toBe(true);
  });

  it('leaves objects open unless the protocol closes them', () => {
    const methods = buildHostProtocolSchema().methods as Record<string, { params: JsonObject; result: JsonObject }>;
    expect(methods['host/auth/status'].result.additionalProperties).toBeUndefined();
    expect(methods['fs/createDirectory'].params.additionalProperties).toBe(false);
  });

  it('describes every payload as a typed object, a marked structural guard, or nothing opaque', () => {
    const text = serializeHostProtocolSchema();
    expect(text).not.toContain('$ref');
    expect(text.match(/"\$schema"/g)).toHaveLength(1);
    const methods = buildHostProtocolSchema().methods as Record<string, { params: JsonObject; result: JsonObject }>;
    expect(methods['turn/send'].params).toMatchObject({
      required: ['sessionId', 'text'],
      'x-structuralGuard': true,
    });
    // A bare {} accepts anything: a payload Zod could not represent would otherwise vanish quietly.
    expect(findUnconstrained(buildHostProtocolSchema())).toEqual(DELIBERATELY_UNCONSTRAINED);
  });
});
