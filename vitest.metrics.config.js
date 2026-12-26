import { defineConfig } from 'vitest/config';

// Pure calendar calculations, with no Svelte or browser setup. Keep the
// ordinary unit and verification commands on the full application config.
export default defineConfig({
  test: {
    include: ['src/lib/utils/comparisonMetrics.test.js'],
    environment: 'node',
    pool: 'vmThreads',
    fileParallelism: false,
  },
});
