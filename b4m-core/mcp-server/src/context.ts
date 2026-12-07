import type { ApiKeyExposureCeiling } from '@bike4mind/common';
import type { BlobClient } from './transport/blobs';
import type { ApiTransport } from './transport/types';
import type { ToolsetId } from './toolsets';

export type ExposureCeiling = ApiKeyExposureCeiling;

/** Everything transport-specific a tool may depend on. The package itself does no I/O. */
export interface ToolContext {
  transport: ApiTransport;
  /** Byte transfers to the signed upload and download URLs the publish routes return; host-checked per call. */
  blobs: BlobClient;
  kind: 'stdio' | 'http';
  /** Scopes the caller's key holds; `'all'` when unknown or keyless (nothing is filtered out). */
  scopes: readonly string[] | 'all';
  /**
   * Widest audience the key may publish to without its owner's approval; absent means uncapped. Informational for
   * tools: the publish services enforce it and answer 202 needs_confirmation above it, so a tool never decides exposure.
   */
  exposureCeiling?: ExposureCeiling;
  /** Aborts when the call's time budget runs out; tools pass it to every blob transfer. Absent: no deadline. */
  signal?: AbortSignal;
  toolsets: ReadonlySet<ToolsetId>;
  /** Longest a single tool call may block, in seconds. Clamped again to WAIT_BUDGET_SECONDS[kind]. */
  waitBudgetSeconds: number;
  /** Deployment origin, used to render links and install lines. */
  baseUrl: string;
}

/** Hard ceiling per transport: a hosted request must return inside the platform timeout, stdio may wait longer. */
export const WAIT_BUDGET_SECONDS = { http: 25, stdio: 900 } as const;

/** Largest inline content a tool may send in one call, in bytes; the tools that take inline content enforce it. */
export const MCP_INLINE_CONTENT_MAX_BYTES = 4 * 1024 * 1024;
