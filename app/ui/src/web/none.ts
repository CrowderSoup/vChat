// The phone and desktop builds: no browser backend (vite.config.ts picks).
import type { WebBackend } from './index.ts';
export const web: WebBackend | null = null;
