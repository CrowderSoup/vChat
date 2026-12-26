// The browser app end to end: the real page and WebAssembly core in Chromium,
// the real server, and the CLI (the phone's core) as Aaron's phone and as
// Azure's phone, which approves Azure's browser.
//
//   scripts/build-web-core.sh && (cd core && cargo build -p vchat-cli)
//   cd web/e2e && npm ci && npx playwright install chromium && npm test
//
// CHROME=/path uses an installed browser; E2E_BROWSER=firefox another kind. SHOTS=dir saves screenshots.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createReadStream, existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { extname, join, resolve } from 'node:path';
import * as playwright from 'playwright';
import { csp } from '../csp.mjs';

const root = resolve(import.meta.dirname, '../..');
const API = 'http://localhost:8017';
const WEB = 'http://localhost:8018';
const site = join(root, 'app/ui/build-web');
const cli = process.env.VCHAT_CLI ?? join(root, 'core/target/debug/vchat');
const dir = mkdtempSync(join(tmpdir(), 'vchat-e2e-'));
const env = {
  ...process.env,
  DEBUG: 'true',
  DATABASE_URL: `sqlite:///${dir}/db.sqlite3`,
  PUBLIC_URL: API,
  WEB_ORIGIN: WEB,
  BLOB_LOCAL_DIR: `${dir}/blobs`,
  BLOB_BUCKET: '',
  FCM_SERVICE_ACCOUNT: '',
  SENTRY_DSN: '',
  DEVICE_LOGIN_INTERVAL_SECONDS: '1',
};

execFileSync('npm', ['run', 'build:web'], { cwd: join(root, 'app/ui'), env: { ...process.env, VITE_VCHAT_SERVER: API }, stdio: 'ignore' });
const manage = (...args) =>
  execFileSync('uv', ['run', 'python', 'manage.py', ...args], { cwd: join(root, 'server'), env }).toString().trim().split('\n').pop();
manage('migrate');
const server = spawn('uv', ['run', 'uvicorn', 'config.asgi:application', '--port', '8017', '--log-level', 'warning'], {
  cwd: join(root, 'server'),
  env,
  stdio: ['ignore', 'ignore', 'inherit'],
  detached: true,
});
// Static files with the policy they're served with (nginx.conf).
const policy = csp(site, API);
const types = { '.js': 'text/javascript', '.html': 'text/html', '.css': 'text/css', '.wasm': 'application/wasm', '.png': 'image/png', '.json': 'application/json' };
const pages = http
  .createServer((request, response) => {
    const path = join(site, request.url === '/' ? 'index.html' : new URL(request.url, WEB).pathname);
    response.setHeader('Content-Security-Policy', policy);
    if (!existsSync(path)) return void response.writeHead(404).end();
    response.setHeader('Content-Type', types[extname(path)] ?? 'application/octet-stream');
    createReadStream(path).pipe(response);
  })
  .listen(8018);

const phone = (name) => {
  const token = manage('create_device', name, '--create-user');
  return (...args) =>
    execFileSync(cli, ['--state', join(dir, name), ...args], { env: { ...process.env, VCHAT_SERVER: API, VCHAT_TOKEN: token } })
      .toString()
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line));
};
const until = async (what, check) => {
  for (let i = 0; i < 80; i++) {
    const result = await check();
    if (result) return result;
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`never happened: ${what}`);
};
const step = (text) => console.log(`ok  ${text}`);

let browser;
const problemsSoFar = [];
try {
  await until('the server is up', () => fetch(`${API}/healthz`).then((r) => r.ok).catch(() => false));
  const aaron = phone('aaron');
  const azure = phone('azure');
  aaron('whoami');
  azure('whoami');
  const [chat] = aaron('dm', 'azure');
  aaron('send', chat.id, 'before the browser');
  azure('sync');

  browser = await playwright[process.env.E2E_BROWSER || 'chromium'].launch({ executablePath: process.env.CHROME || undefined });
  const context = await browser.newContext({ viewport: { width: 1200, height: 780 } });
  const problems = problemsSoFar;
  const open = async (ctx = context) => {
    const page = await ctx.newPage();
    page.on('console', (m) => m.type() === 'error' && problems.push(m.text()));
    page.on('pageerror', (e) => problems.push(String(e)));
    // Ours are plain { message } objects, which 'pageerror' can't describe.
    await page.addInitScript(() =>
      addEventListener('unhandledrejection', (e) => console.error('unhandled', JSON.stringify(e.reason), e.reason?.stack ?? '')),
    );
    await page.goto(WEB);
    return page;
  };
  const shot = (page, name) => process.env.SHOTS && page.screenshot({ path: join(process.env.SHOTS, `${name}.png`) });
  const signIn = async (page) => {
    await page.getByRole('button', { name: 'Sign in with your phone' }).click();
    const code = await page.locator('.code').textContent();
    await page.getByRole('img', { name: 'Sign-in link for your phone' }).waitFor();
    await shot(page, 'sign-in');
    manage('approve_device_login', code, 'azure');
    await page.getByText('Approve this browser on your other device').waitFor();
    return page.locator('.code-inline').textContent();
  };

  let page = await open();
  await page.getByText('Remember this computer').waitFor();
  assert(await page.getByRole('checkbox').isChecked(), 'remember is on by default');
  await shot(page, 'start');
  if (!process.env.E2E_BROWSER) {
    const cdp = await context.newCDPSession(page);
    const manifest = await until('the manifest', async () => {
      const found = await cdp.send('Page.getAppManifest');
      return found.data && found;
    });
    assert.deepEqual(manifest.errors, []);
    for (const icon of JSON.parse(manifest.data).icons) assert(existsSync(join(site, icon.src)), icon.src);
    const { installabilityErrors } = await cdp.send('Page.getInstallabilityErrors');
    // The test's own window is a private one.
    assert.deepEqual(installabilityErrors.map((e) => e.errorId).filter((id) => id !== 'in-incognito'), []);
    // Chrome's offer (not made in a private window), as the page hears it.
    await page.evaluate(() => {
      const offer = new Event('beforeinstallprompt', { cancelable: true });
      offer.prompt = async () => (window.prompted = true);
      window.dispatchEvent(offer);
    });
    step('can be installed as an app');
  }
  const shown = await signIn(page);
  await shot(page, 'approve');
  step('signs in by code');

  const [[pending]] = azure('devices');
  assert.equal(pending.code, shown);
  assert.match(pending.name, /^(Chrome|Firefox|Safari) on /);
  assert.equal(pending.platform, 'web');
  azure('approve', pending.id);
  const row = page.locator('aside').getByText('Aaron').first();
  await row.waitFor();
  step('the phone sees the same code and lets it in; its chats appear by themselves');

  await row.click();
  await page.getByText('Pick a chat').waitFor({ state: 'detached' });
  assert.equal(await page.getByText('before the browser').count(), 0, 'no history on a new device');
  aaron('send', chat.id, 'hello browser');
  await page.locator('.pane').getByText('hello browser').waitFor();
  step('a message arrives live');

  const box = page.locator('.pane').getByRole('textbox');
  await box.fill('hello from Chrome PLAINTEXT-CANARY');
  await box.press('Enter');
  await until('Aaron gets it', () => aaron('sync').some((e) => e.message?.body?.startsWith('hello from Chrome')));
  assert(azure('sync').some((e) => e.message?.outgoing && e.message.body.startsWith('hello from Chrome')));
  step('a message sent reaches Aaron, and Azure’s own phone');

  const png = readFileSync(join(root, 'app/ui/static/icon.png'));
  await page.locator('.pane input[type=file]').first().setInputFiles({ name: 'a.png', mimeType: 'image/png', buffer: png });
  // Uploaded while you write the caption. A removed one goes no further.
  const blobs = () => (existsSync(`${dir}/blobs/blobs`) ? readdirSync(`${dir}/blobs/blobs`).length : 0);
  await until('it uploads before Send', () => blobs() === 1);
  const many = ['b', 'c', 'd', 'e'].map((n) => ({ name: `${n}.png`, mimeType: 'image/png', buffer: png }));
  await page.locator('.pane input[type=file]').first().setInputFiles(many);
  await page.getByRole('button', { name: 'Remove photo 5' }).click();
  await page.getByRole('button', { name: 'Remove photo 4' }).click();
  await box.fill('a picture');
  await page.getByRole('button', { name: 'Send' }).click(); // waits for the picture to be ready
  const photo = await until('the photo arrives', () => aaron('sync').find((e) => e.message?.kind === 'photo'));
  assert.equal(photo.message.photos.length, 3);
  aaron('getphoto', photo.message.id, join(dir, 'got.jpg'));
  assert.deepEqual([...readFileSync(join(dir, 'got.jpg')).subarray(0, 3)], [0xff, 0xd8, 0xff]);
  writeFileSync(join(dir, 'send.png'), png);
  aaron('photo', chat.id, join(dir, 'send.png'), 'from the phone');
  await page.locator('.pane').getByText('from the phone').waitFor();
  await until('it shows', () =>
    page.locator('.pane img').evaluateAll((all) => all.length >= 2 && all.every((i) => i.naturalWidth > 0)),
  );
  await shot(page, 'chat');
  step('photos both ways');

  // Out of sight: it says who wrote, not what, and it stays unread.
  await page.evaluate(() => {
    window.notes = [];
    window.Notification = class {
      static permission = 'granted';
      constructor(title, options) {
        window.notes.push(`${title} ${options.body}`);
      }
    };
    Object.defineProperty(document, 'hidden', { value: true, configurable: true });
    document.hasFocus = () => false;
  });
  aaron('send', chat.id, 'a secret surprise');
  await until('a notification', () => page.evaluate(() => window.notes.length));
  assert.deepEqual(await page.evaluate(() => window.notes), ['vChat New message from Aaron']);
  await until('the title counts it', async () => (await page.title()) === '(1) vChat');
  await page.evaluate(() => {
    delete document.hidden;
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await page.locator('.pane').getByText('a secret surprise').waitFor();
  await until('it was read', async () => (await page.title()) === 'vChat');
  step('notifies without the words, and counts unread in the title');

  // You, with a chat open beside the list; and back to it.
  await page.getByRole('button', { name: 'You', exact: true }).click();
  await page.getByRole('button', { name: 'Sign out of this browser' }).waitFor();
  if (!process.env.E2E_BROWSER) {
    await shot(page, 'install');
    await page.getByRole('button', { name: 'Install', exact: true }).click();
    assert(await page.evaluate(() => window.prompted));
    await page.getByRole('button', { name: 'Install', exact: true }).waitFor({ state: 'detached' });
  }
  aaron('send', chat.id, 'while in You');
  await until('it stays unread', async () => (await page.title()) === '(1) vChat');
  await page.getByRole('button', { name: 'Back to chats' }).click();
  await page.locator('.pane').getByText('while in You').waitFor();
  await until('it was read', async () => (await page.title()) === 'vChat');
  step('You opens with a chat open');

  const other = await open();
  await other.getByText('vChat is open in another tab.').waitFor();
  await other.getByRole('button', { name: 'Use here' }).click();
  await other.locator('aside').getByText('Aaron').first().waitFor();
  await page.getByText('vChat is open in another tab.').waitFor();
  await page.close();
  page = other;
  await page.reload();
  await page.locator('aside').getByText('Aaron').first().click();
  await page.locator('.pane').getByText('hello from Chrome').waitFor();
  aaron('send', chat.id, 'after the reload');
  await page.locator('.pane').getByText('after the reload').waitFor();
  step('another tab can take over, and a reload keeps the chats');

  // What's on disk: no words, no token, and no key a script could export.
  const onDisk = await page.evaluate(async () => {
    const vault = await new Promise((done) => {
      const request = indexedDB.open('vchat', 1);
      request.onsuccess = () => {
        const get = request.result.transaction('vault').objectStore('vault').get('session');
        get.onsuccess = () => done(get.result);
      };
    });
    const names = [];
    for await (const name of (await navigator.storage.getDirectory()).keys()) names.push(name);
    return { extractable: vault.wrap.extractable, fields: Object.keys(vault).sort(), names, local: JSON.stringify(localStorage) };
  });
  assert.equal(onDisk.extractable, false);
  assert.deepEqual(onDisk.fields, ['iv', 'sealed', 'used', 'wrap']);
  assert(onDisk.names.length > 0);
  assert(!/vct_|CANARY/.test(onDisk.local));
  await page.goto('about:blank'); // lets go of the files
  await new Promise((r) => setTimeout(r, 1000));
  const bare = await context.newPage();
  await bare.route(`${WEB}/bare`, (route) => route.fulfill({ contentType: 'text/html', body: '<p>bare' }));
  await bare.goto(`${WEB}/bare`);
  const disk = await bare.evaluate(async () => {
    let size = 0;
    const found = [];
    const walk = async (d) => {
      for await (const [, handle] of d.entries()) {
        if (handle.kind === 'directory') await walk(handle);
        else {
          const text = new TextDecoder('latin1').decode(await (await handle.getFile()).arrayBuffer());
          size += text.length;
          for (const word of ['CANARY', 'vchat_messages', 'CREATE TABLE', 'vct_', 'aaron'])
            if (text.includes(word)) found.push(word);
        }
      }
    };
    await walk(await navigator.storage.getDirectory());
    return { size, found };
  });
  assert(disk.size > 100_000, `looked at the real files (${disk.size} bytes)`);
  assert.deepEqual(disk.found, []);
  await bare.close();
  step(`nothing readable on disk (${Math.round(disk.size / 1024)} KB looked through)`);

  await page.goto(WEB);
  await page.locator('aside').getByText('Aaron').first().waitFor();
  azure('reject', pending.id);
  aaron('send', chat.id, 'not for the browser');
  await page.reload();
  await page.getByRole('button', { name: 'Sign in with your phone' }).waitFor();
  azure('sync');
  assert.equal(await page.evaluate(async () => (await indexedDB.databases()).length), 1);
  step('removed from the phone: signed out');

  // Not remembered: works, and keeps nothing.
  const guest = await browser.newContext({ viewport: { width: 420, height: 800 } });
  page = await open(guest);
  await page.getByRole('checkbox').uncheck();
  await signIn(page);
  const [[second]] = azure('devices');
  azure('approve', second.id);
  await page.getByText('Aaron').first().waitFor();
  await shot(page, 'narrow');
  await page.reload();
  await page.getByRole('button', { name: 'Sign in with your phone' }).waitFor();
  assert.equal(
    await page.evaluate(async () => {
      let n = 0;
      for await (const _ of (await navigator.storage.getDirectory()).keys()) n++;
      return n;
    }),
    0,
  );
  step('not remembered: gone with the tab');

  // Signing out itself.
  await page.getByRole('checkbox').check();
  await signIn(page);
  const [[third]] = azure('devices');
  azure('approve', third.id);
  await page.getByText('Aaron').first().waitFor();
  await page.getByRole('button', { name: 'You', exact: true }).click();
  await page.getByText('Your other devices').waitFor();
  await shot(page, 'you');
  await page.getByRole('button', { name: 'Sign out of this browser' }).click();
  await page.getByRole('button', { name: 'Sign out', exact: true }).click();
  await page.getByRole('button', { name: 'Sign in with your phone' }).waitFor();
  step('signs out');

  const real = problems.filter((p) => !/status of 401/.test(p));
  assert.deepEqual(real, [], 'nothing blocked by the policy, no errors in the console');
  step('no console errors');
} catch (e) {
  console.error(e);
  console.error('console:', problemsSoFar);
  if (process.env.SHOTS)
    for (const [i, p] of (browser?.contexts() ?? []).flatMap((c) => c.pages()).entries())
      await p.screenshot({ path: join(process.env.SHOTS, `failed-${i}.png`) }).catch(() => {});
  process.exitCode = 1;
} finally {
  await browser?.close();
  pages.close();
  process.kill(-server.pid);
}
