import { defineConfig } from 'vitest/config';

// 로컬 PostgreSQL 이 필요한 모의 E2E. 기본 `npm test` 에는 포함되지 않음 → ./scripts/test-worker-e2e.sh
export default defineConfig({
  test: {
    environment: 'node',
    include: ['tests/e2e/**/*.e2e.ts'],
    fileParallelism: false,
    testTimeout: 60_000,
  },
});
