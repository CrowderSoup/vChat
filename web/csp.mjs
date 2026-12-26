// The browser app's Content-Security-Policy: `node csp.mjs <site>` prints it.
// Only its own files run; it talks only to vChat's API and photo bucket. The
// page's one inline script (SvelteKit's start-up) is allowed by its hash.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export function csp(site, connect = process.env.CSP_CONNECT) {
  const html = readFileSync(`${site}/index.html`, 'utf8');
  const hashes = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(
    ([, code]) => `'sha256-${createHash('sha256').update(code).digest('base64')}'`,
  );
  if (hashes.length !== 1) throw new Error(`expected one inline script, found ${hashes.length}`);
  return [
    "default-src 'none'",
    `script-src 'self' 'wasm-unsafe-eval' ${hashes[0]}`,
    "worker-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "font-src 'self'",
    "manifest-src 'self'",
    `connect-src 'self' ${connect || 'https://vchat.crowdersoup.com https://sfo3.digitaloceanspaces.com/crowdersoup-vchat/'}`,
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
  ].join('; ');
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) console.log(csp(process.argv[2]));
