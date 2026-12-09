/**
 * The optional native pieces a host may run without. composeHost checks each once at start and
 * leaves out what needs a missing one; no check loads a native module.
 *
 * node:sqlite is not among them: the runtime core opens it as it loads (main/chat/evaluationBudget.ts),
 * so it is a requirement, met by Node 24 (checked before anything loads, see headless/cli.ts) and
 * by Electron's bundled Node. Local history still stays off when its store fails to open.
 */
export type NativePieces = {
  /** `node-pty`, behind the `terminals` capability. */
  pty: boolean;
  /** The Xcode simulator toolchain, behind the simulator tools. */
  simulator: boolean;
};

export type NativePieceProbes = {
  platform: NodeJS.Platform;
  /**
   * True when the caller's build can find node-pty. Owned by the caller: only its bundler knows
   * where the module sits, and a headless host ships none, so absent means false.
   */
  resolvePty?(): boolean;
};

/** The simulator tools drive Xcode's `xcrun simctl`, so only a Mac has them. */
export function simulatorToolsPresent(platform: NodeJS.Platform): boolean {
  return platform === 'darwin';
}

export function detectNativePieces(probes: NativePieceProbes): NativePieces {
  return {
    pty: probes.resolvePty?.() ?? false,
    simulator: simulatorToolsPresent(probes.platform),
  };
}
