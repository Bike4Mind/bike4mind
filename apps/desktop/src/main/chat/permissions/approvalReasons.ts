// The codes live in shared so the renderer can type its copy by them (approvalModes.ts).
export * from '@shared/approvalReasons';

/** Why a shell call ran outside the full sandbox without asking (tools/sandboxRouting.ts). */
export type SandboxRoute = 'network' | 'signing' | 'nesting';
