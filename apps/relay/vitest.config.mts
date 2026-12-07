import { defineConfig } from 'vitest/config';
import { sharedTest } from '../../vitest.shared';

export default defineConfig({
  test: {
    ...sharedTest,
    environment: 'node',
    exclude: ['**/node_modules/**', '**/dist/**'],
  },
});
