import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';
import { sharedTest } from '../../vitest.shared';

export default defineConfig({
  plugins: [react()],
  test: {
    ...sharedTest,
    environment: 'jsdom',
    // Render tests assert the local-time-plus-UTC wording, so the viewer's zone is pinned away from UTC.
    env: { TZ: 'America/Los_Angeles' },
    setupFiles: ['./vitest.setup.ts'],
  },
});
