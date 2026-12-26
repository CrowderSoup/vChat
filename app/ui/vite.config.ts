import adapter from '@sveltejs/adapter-static';
import { sveltekit } from '@sveltejs/kit/vite';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';

// VCHAT_WEB=1: vChat as a page (chat.crowdersoup.com, web/), with the Rust
// core as WebAssembly in a worker. Otherwise the phone and desktop app's
// window, which has none of that in it.
const web = process.env.VCHAT_WEB === '1';
const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));

export default defineConfig({
  plugins: [
    sveltekit({
      adapter: adapter({ fallback: 'index.html', ...(web ? { pages: 'build-web', assets: 'build-web' } : {}) }),
      compilerOptions: { runes: true },
      version: { pollInterval: 0 },
    }),
  ],
  resolve: {
    alias: {
      '#web': here(web ? './src/web/index.ts' : './src/web/none.ts'),
      'vchat-web-core': here('./web-core/vchat_web.js'),
    },
  },
  worker: { format: 'es' },
  server: { host: '127.0.0.1', port: web ? 5175 : 5174, strictPort: true },
  build: web
    ? // The oldest browsers with what the storage needs (OPFS access handles).
      { target: ['chrome108', 'edge108', 'firefox114', 'safari16.4'] }
    : // The oldest WebView we run on: Android 12's Chrome 95 (the Pixel 4 test
      // phone). It keeps CSS fallbacks (100vh before 100dvh) the minifier would
      // otherwise drop, and keeps JS syntax Chrome 95 can parse.
      { target: ['chrome95', 'safari15'], cssTarget: ['chrome95', 'safari15'] },
});
