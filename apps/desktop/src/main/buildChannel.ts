export type BuildChannel = 'canary' | 'stable';

// Baked in by electron.vite.config.ts; the Canary fork's packaging sets B4M_BUILD_CHANNEL=canary.
export const BUILD_CHANNEL: BuildChannel = process.env.B4M_BUILD_CHANNEL === 'canary' ? 'canary' : 'stable';
