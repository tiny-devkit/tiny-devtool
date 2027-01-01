import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vite'
import { createNativeHostViteConfig } from '@tiny-devkit/host-native/vite'

const desktopRoot = path.dirname(fileURLToPath(import.meta.url))
const baseFactory = createNativeHostViteConfig({
  packageRoot: path.join(desktopRoot, 'host-runtime'),
  serviceLibName: 'TinyDesktopService',
  webTarget: 'chrome120',
  serviceTarget: 'es2022',
  minify: false,
})

export default defineConfig((env) => {
  const cfg = baseFactory(env)
  return {
    ...cfg,
    root: cfg.root ?? desktopRoot,
    build: {
      ...cfg.build,
      commonjsOptions: {
        ...cfg.build.commonjsOptions,
        include: [
          ...(Array.isArray(cfg.build.commonjsOptions?.include) ? cfg.build.commonjsOptions.include : []),
          /components[\\/]/,
          /packages[\\/]/,
          /renderers[\\/]/,
        ],
      },
    },
  }
})
