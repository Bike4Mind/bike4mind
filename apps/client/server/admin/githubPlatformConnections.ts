import { z } from 'zod';
import type { AuditChange, IOrgGitHubConnectionDocument, IOrgGitHubConnectionResponse } from '@bike4mind/common';

const MAX_PRIVATE_KEY_LENGTH = 16384;
const MAX_REPO_NAME_LENGTH = 200;
const MAX_NAME_LENGTH = 100;

// Owner: 1-39 chars, alphanumeric or single hyphens (not at start/end). Repo: 1-100 chars.
const GITHUB_REPO_FORMAT_REGEX = /^[a-zA-Z0-9](?:[a-zA-Z0-9]|-(?=[a-zA-Z0-9])){0,38}\/[a-zA-Z0-9._-]{1,100}$/;

const repoFormatSchema = z
  .string()
  .max(MAX_REPO_NAME_LENGTH)
  .regex(GITHUB_REPO_FORMAT_REGEX, 'Invalid repository format. Expected: owner/repo');

const nameSchema = z.string().trim().min(1, 'name is required').max(MAX_NAME_LENGTH, 'name too long');
const appIdSchema = z.string().min(1, 'appId is required').max(50, 'appId too long');
const privateKeySchema = z.string().min(1, 'privateKey is required').max(MAX_PRIVATE_KEY_LENGTH, 'privateKey too long');

export const CreatePlatformConnectionSchema = z.object({
  name: nameSchema,
  appId: appIdSchema,
  installationId: z.string().min(1, 'installationId is required').max(50, 'installationId too long'),
  privateKey: privateKeySchema,
  allowedRepositories: z.array(repoFormatSchema).optional(),
});

export const UpdatePlatformConnectionSchema = z.object({
  name: nameSchema.optional(),
  enabled: z.boolean().optional(),
  allowedRepositories: z.array(repoFormatSchema).optional(),
});

export const RotatePlatformKeySchema = z.object({
  appId: appIdSchema,
  privateKey: privateKeySchema,
});

export function platformConnectionDisplayName(name: string | undefined): string {
  return `Platform GitHub connection: ${name ?? 'unnamed'}`;
}

export function maskSecret(secret: string): string {
  if (!secret) return '';
  if (secret.length <= 4) return '****';
  return '*'.repeat(secret.length - 4) + secret.slice(-4);
}

export function buildPlatformConnectionResponse(
  connection: IOrgGitHubConnectionDocument,
  options?: { decryptedPrivateKey?: string }
): IOrgGitHubConnectionResponse {
  const timestamps = connection as unknown as { createdAt?: Date; updatedAt?: Date };
  const response: IOrgGitHubConnectionResponse = {
    id: connection.id,
    organizationId: connection.organizationId,
    name: connection.name,
    connectionType: connection.connectionType,
    appId: connection.appId,
    installationId: connection.installationId,
    installationTargetType: connection.installationTargetType,
    installationTargetId: connection.installationTargetId,
    repositorySelection: connection.repositorySelection,
    permissions: connection.permissions,
    connectedBy: connection.connectedBy,
    connectedAt: connection.connectedAt.toISOString(),
    allowedRepositories: connection.allowedRepositories || [],
    enabled: connection.enabled,
    isSystemDefault: connection.isSystemDefault,
    health: {
      lastUsedAt: connection.lastUsedAt?.toISOString(),
      lastLatencyMs: connection.lastLatencyMs,
      lastError: connection.lastError || undefined,
      rateLimitRemaining: connection.rateLimitRemaining,
      rateLimitLimit: connection.rateLimitLimit,
      rateLimitResetAt: connection.rateLimitResetAt?.toISOString(),
    },
    createdAt: timestamps.createdAt?.toISOString() || connection.connectedAt.toISOString(),
    updatedAt: timestamps.updatedAt?.toISOString() || connection.connectedAt.toISOString(),
  };
  if (options?.decryptedPrivateKey) {
    response.privateKeyMasked = maskSecret(options.decryptedPrivateKey);
  }
  if (connection.suspendedAt) {
    response.suspendedAt = connection.suspendedAt.toISOString();
  }
  return response;
}

export function diffPlatformConnectionUpdate(
  existing: IOrgGitHubConnectionDocument,
  data: z.infer<typeof UpdatePlatformConnectionSchema>
): AuditChange[] {
  const changes: AuditChange[] = [];
  const beforeRepositories = existing.allowedRepositories ?? [];
  if (data.name !== undefined && data.name !== existing.name) {
    changes.push({ field: 'name', before: existing.name, after: data.name });
  }
  if (
    data.allowedRepositories !== undefined &&
    JSON.stringify(beforeRepositories) !== JSON.stringify(data.allowedRepositories)
  ) {
    changes.push({ field: 'allowedRepositories', before: beforeRepositories, after: data.allowedRepositories });
  }
  if (data.enabled !== undefined && data.enabled !== existing.enabled) {
    changes.push({ field: 'enabled', before: existing.enabled, after: data.enabled });
  }
  return changes;
}
