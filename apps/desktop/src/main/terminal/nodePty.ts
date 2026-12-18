import { createRequire } from 'node:module';

/**
 * Whether node-pty can be found, without loading it: electron-vite leaves the native module
 * external, so it sits beside main's bundle (see terminal/index.ts, which loads it on first open).
 */
export function nodePtyResolves(): boolean {
  try {
    createRequire(__filename).resolve('node-pty');
    return true;
  } catch {
    return false;
  }
}
