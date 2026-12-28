import { defineConfig } from 'vite'
import vue from '@vitejs/plugin-vue'
export default defineConfig({
  root: 'ui',
  base: './',
  plugins: [vue()],
  build: { outDir: '../dist', emptyOutDir: true, target: 'es2023' },
  server: { host: '127.0.0.1' }
})
