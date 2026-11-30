import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import { viteSingleFile } from 'vite-plugin-singlefile'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = dirname(fileURLToPath(import.meta.url))

export default defineConfig({
  root: ROOT,
  plugins: [react(), viteSingleFile()],
  build: {
    outDir: join(ROOT, '..', 'dist'),
    emptyOutDir: true,
    assetsInlineLimit: 100_000_000,
  },
})
