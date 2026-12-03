import legacy from '@vitejs/plugin-legacy';
import vue from '@vitejs/plugin-vue';
import path from 'path';
import { defineConfig } from 'vite';

// https://vitejs.dev/config/
export default defineConfig(({ command, mode }) => ({
  plugins: [
    vue(),
    legacy(),
    ...(command === 'build' && (mode === 'test' || mode === 'deployment-test')
      ? [{
          name: 'vivian-test-entry',
          transformIndexHtml: {
            order: 'pre' as const,
            handler: () => [{
              tag: 'script',
              attrs: { type: 'module', src: mode === 'test' ? '/test/app/entry.ts' : '/test/app/deployment-entry.ts' },
              injectTo: 'body' as const,
            }],
          },
        }]
      : []),
  ],
  resolve: {
    alias: {
      '@': path.resolve(import.meta.dirname, './src'),
    },
  },
  build: {
    // Ionic's shared runtime is larger than Vite's default warning threshold.
    chunkSizeWarningLimit: 1500,
    rolldownOptions: {
      checks: {
        bundlerTimings: false,
      },
    },
  },
}));
