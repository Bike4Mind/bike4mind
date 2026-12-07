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

const checkedInPath = resolve(__dirname, '../../protocol/host-protocol.schema.json');

describe('host protocol schema export', () => {
  it('matches the checked-in file (regenerate with `pnpm --filter @bike4mind/desktop protocol:schema`)', () => {
    expect(readFileSync(checkedInPath, 'utf8') === serializeHostProtocolSchema()).toBe(true);
  });

  it('is deterministic', () => {
    expect(serializeHostProtocolSchema()).toBe(serializeHostProtocolSchema());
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
});
