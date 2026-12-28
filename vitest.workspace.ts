import { defineWorkspace } from 'vitest/config'

export default defineWorkspace([
  'cli/vitest.config.ts',
  'web/vitest.config.ts',
  'simulator/vitest.config.ts',
  'desktop/vitest.config.ts',
])
