import { defineConfig } from 'vitest/config';

// Each test file migrates its own isolated database. Cap parallel workers so
// PostgreSQL's shared lock table is not exhausted when all files run together.
export default defineConfig({
  test: {
    maxWorkers: 4,
  },
});
