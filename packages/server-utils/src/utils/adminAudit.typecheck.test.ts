import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const helperPath = fileURLToPath(new URL('./adminAudit.ts', import.meta.url));
const declarationsPath = fileURLToPath(new URL('./adminAudit.consumer.d.ts', import.meta.url));
const ipStubPath = fileURLToPath(new URL('./ip.ts', import.meta.url));
// Stands in for the helper's relative `./ip` import, which noResolve would otherwise leave unresolved.
const ipStub = `export declare function getClientIp(req: import('express').Request): string;\n`;
const organizationAuditStubPath = fileURLToPath(new URL('./organizationAudit.ts', import.meta.url));
const organizationAuditStub = `
export declare const organizationLifecycleAuditActions: Readonly<Record<string, string>>;
export declare function recordOrganizationAuditEvent(input: {
  organizationId: string;
  actorUserId: string;
  action: string;
}): Promise<void>;
`;

// Isolate the consumer's request type from the client's ambient Express augmentation and the
// dependencies' own declaration graphs. Only the impersonation claim is intentionally absent.
const consumerDeclarations = `
declare module 'express' {
  export type User = {
    id: string;
    username: string;
    name: string;
    email?: string | null;
    isAdmin: boolean;
  };
  export type Request<P = unknown, R = unknown, B = unknown, Q = unknown, L = unknown> = {
    user?: User;
    apiKeyInfo?: { keyId: string };
    logger?: { error(message: string, meta: unknown): void };
    headers: { 'user-agent'?: string };
    requestId: string;
    url: string;
  };
}
declare module '@bike4mind/common' {
  export type AuditActor = {
    kind: 'user' | 'apiKey' | 'system';
    scope: 'platform' | 'organization';
    userId?: string;
    email?: string;
    name: string;
    wasAdmin: boolean;
    impersonatedUserId?: string;
    apiKeyId?: string;
  };
  export type StoredAuditContext = {
    ip: string;
    userAgent?: string;
    requestId: string;
    route: string;
    source: 'admin_ui' | 'api_key' | 'script' | 'worker';
  };
  export type AuditEntry = { id: string; actor: AuditActor };
  export type AdminAuditAction =
    | 'user.role.admin_granted'
    | 'user.role.denied'
    | 'user.credits.denied'
    | 'org.owner.transferred';
  export type AuditTarget = { kind: string; id: string; displayName: string };
  export const AdminActionReasonSchema: {
    safeParse(
      value: unknown
    ): { success: true; data: string } | { success: false; error: { issues: { message: string }[] } };
  };
  export const ADMIN_AUDIT_CREDIT_GRANT_ACTIONS: AdminAuditAction[];
  export const ADMIN_AUDIT_DEFAULT_CRITICAL_GRANT_CREDITS: number;
  export const ADMIN_AUDIT_DEFAULT_DAILY_GRANT_CREDITS: number;
  export class BadRequestError extends Error {}
  export class ForbiddenError extends Error {}
  export enum CreditHolderType {
    User = 'User',
    Organization = 'Organization',
  }
  export function isCreditBalanceCapExceededError(error: unknown): error is {
    ownerType: CreditHolderType;
    ownerId: string | null;
    balance: number;
    heldCredits: number;
    cap: number;
    requestedCredits: number;
  };
}
declare module '@bike4mind/database/models/infra/admin/AdminAuditLogModel' {
  export const adminAuditLogRepository: {
    sumCreditsGranted(actorUserId: string, since: Date): Promise<number>;
  };
}
declare module '@bike4mind/database/models/infra/ops/AdminSettingsModel' {
  export const adminSettingsRepository: unknown;
}
declare module '@bike4mind/database/models/infra/admin/OrganizationModel' {
  export const organizationRepository: {
    findById(id: string): Promise<{ name: string } | null>;
  };
}
declare module '@bike4mind/database/models/auth/UserModel' {
  export const userRepository: {
    findById(id: string): Promise<import('express').User | null>;
  };
}
declare module '@bike4mind/services/adminAuditService' {
  export type RecordAdminActionInput = {
    action: import('@bike4mind/common').AdminAuditAction;
    actor: import('@bike4mind/common').AuditActor;
    context: import('@bike4mind/common').StoredAuditContext;
    target: import('@bike4mind/common').AuditTarget;
    summary: string;
    details?: Record<string, unknown>;
  };
  export type CreditGrantPolicy = {
    singleGrantCredits: number;
    dailyTotalCredits: number;
    sumCreditsGranted(actorUserId: string, since: Date): Promise<number>;
  };
  export type RecordAdminActionAdapters = {
    db: { adminAuditLog: unknown };
    creditGrantPolicy?: CreditGrantPolicy;
    logger?: unknown;
  };
  export function recordAdminAction(
    input: RecordAdminActionInput,
    adapters: unknown
  ): Promise<import('@bike4mind/common').AuditEntry | null>;
}
declare module '@bike4mind/observability' {
  export class Logger {
    static error(...args: unknown[]): void;
  }
}
declare module '@bike4mind/utils/settings' {
  export function getSettingsMap(db: unknown, options?: unknown): Promise<Record<string, string>>;
  export function getSettingsValue(key: string, settings: Record<string, string>, defaultValue: number): number;
}
`;

const checkConsumer = (helperSource: string) => {
  const options: ts.CompilerOptions = {
    strict: true,
    noEmit: true,
    noResolve: true,
    types: [],
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
  };
  const files = new Map([
    [helperPath, helperSource],
    [declarationsPath, consumerDeclarations],
    [ipStubPath, ipStub],
    [organizationAuditStubPath, organizationAuditStub],
  ]);
  const host = ts.createCompilerHost(options);
  const getSourceFile = host.getSourceFile.bind(host);
  host.getSourceFile = (fileName, languageVersion, onError, shouldCreateNewSourceFile) => {
    const source = files.get(fileName);
    return source === undefined
      ? getSourceFile(fileName, languageVersion, onError, shouldCreateNewSourceFile)
      : ts.createSourceFile(fileName, source, languageVersion, true);
  };

  const program = ts.createProgram([...files.keys()], options, host);
  return ts.getPreEmitDiagnostics(program).map(diagnostic => ({
    code: diagnostic.code,
    message: ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n'),
  }));
};

describe('admin audit consumer types', () => {
  it('compiles the helper without the client global declarations', () => {
    expect(checkConsumer(readFileSync(helperPath, 'utf8'))).toEqual([]);
  });

  it('detects reliance on a globally augmented impersonation claim', () => {
    const source = readFileSync(helperPath, 'utf8');
    const untypedRead = source.replace(/const \{ impersonatedBy \} = [^;]+;/, 'const { impersonatedBy } = user;');

    expect(untypedRead).not.toBe(source);
    expect(checkConsumer(untypedRead)).toEqual([
      { code: 2339, message: "Property 'impersonatedBy' does not exist on type 'User & ActorIdentity'." },
    ]);
  });
});
