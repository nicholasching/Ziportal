import { defineConfig } from 'vite';
import { resolve } from 'node:path';

export default defineConfig({
  root: resolve('src/ui'),
  base: './',
  build: {
    outDir: resolve('dist/ui'),
    emptyOutDir: true,
    sourcemap: false,
    target: 'es2023',
    rolldownOptions: {
      onwarn(warning, report) {
        if (warning.code === 'MODULE_LEVEL_DIRECTIVE' && warning.id?.includes('lucide-react')) return;
        report(warning);
      },
    },
  },
  publicDir: false,
});
