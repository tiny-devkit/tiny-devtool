import { defineWorkspace } from 'vitest/config'

export default defineWorkspace([
  'tools/cli/vitest.config.ts',
  'apps/devtool/vitest.config.ts',
  'apps/devtool-simulator/vitest.config.ts',
  'apps/devtool-desktop/vitest.config.ts',
])
