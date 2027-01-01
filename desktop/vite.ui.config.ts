import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vite'

const desktopRoot = path.dirname(fileURLToPath(import.meta.url))
const uiRoot = path.join(desktopRoot, 'src/ui')
const outDir = path.join(desktopRoot, 'dist/ui')
const logoSvgPath = path.join(desktopRoot, 'assets/logo.svg')
const logoPngPath = path.join(desktopRoot, 'assets/icon.png')

export default defineConfig({
  root: uiRoot,
  base: './',
  publicDir: false,
  resolve: {
    dedupe: ['@tiny-devkit/runtime', 'react', 'react-dom'],
  },
  esbuild: {
    jsx: 'transform',
    jsxFactory: 'React.createElement',
    jsxFragment: 'React.Fragment',
  },
  plugins: [
    {
      name: 'desktop:copy-brand-assets',
      closeBundle() {
        fs.mkdirSync(outDir, { recursive: true })
        if (fs.existsSync(logoSvgPath)) {
          fs.copyFileSync(logoSvgPath, path.join(outDir, 'favicon.svg'))
        }
        if (fs.existsSync(logoPngPath)) {
          fs.copyFileSync(logoPngPath, path.join(outDir, 'icon.png'))
        }
      },
    },
  ],
  build: {
    outDir,
    emptyOutDir: true,
    target: 'es2022',
    sourcemap: false,
    commonjsOptions: {
      include: [/node_modules/, /simulator[\\/]/, /packages[\\/]/],
    },
    rollupOptions: {
      input: {
        index: path.join(uiRoot, 'index.html'),
      },
    },
  },
})
