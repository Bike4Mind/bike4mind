/**
 * The optional native pieces a host may run without. composeHost checks each once at start and
 * leaves out what needs a missing one; none of the checks loads a native module.
 */
export type NativePieces = {
  /** `node:sqlite`, behind local history. */
  sqlite: boolean;
  /** `node-pty`, behind the `terminals` capability. */
  pty: boolean;
  /** The Xcode simulator toolchain, behind the simulator tools. */
  simulator: boolean;
};

export type NativePieceProbes = {
  platform: NodeJS.Platform;
  /**
   * True when the caller's build can load node-pty. Owned by the caller: only its bundler knows
   * where the module sits, and a headless host ships none, so absent means false.
   */
  resolvePty?(): boolean;
};

function sqliteLoads(): boolean {
  try {
    return process.getBuiltinModule('node:sqlite') !== undefined;
  } catch {
    return false;
  }
}

/** The simulator tools drive Xcode's `xcrun simctl`, so only a Mac has them. */
export function simulatorToolsPresent(platform: NodeJS.Platform): boolean {
  return platform === 'darwin';
}

export function detectNativePieces(probes: NativePieceProbes): NativePieces {
  return {
    sqlite: sqliteLoads(),
    pty: probes.resolvePty?.() ?? false,
    simulator: simulatorToolsPresent(probes.platform),
  };
}
