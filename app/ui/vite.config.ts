import adapter from '@sveltejs/adapter-static';
import { sveltekit } from '@sveltejs/kit/vite';
import { defineConfig } from 'vite';
export default defineConfig({
  plugins: [
    sveltekit({
      adapter: adapter({ fallback: 'index.html' }),
      compilerOptions: { runes: true },
      version: { pollInterval: 0 },
    }),
  ],
  server: { host: '127.0.0.1', port: 5174, strictPort: true },
  // The oldest WebView we run on: Android 12's Chrome 95 (the Pixel 4 test
  // phone). It keeps CSS fallbacks (100vh before 100dvh) the minifier would
  // otherwise drop, and keeps JS syntax Chrome 95 can parse.
  build: { target: ['chrome95', 'safari15'], cssTarget: ['chrome95', 'safari15'] },
});
