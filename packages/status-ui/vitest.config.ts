import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';
import { sharedTest } from '../../vitest.shared';

export default defineConfig({
  plugins: [react()],
  test: {
    ...sharedTest,
    environment: 'jsdom',
    setupFiles: ['./vitest.setup.ts'],
  },
});
